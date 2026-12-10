# OMP Freehand V40 — native-first integration

V40 is derived from the exact V36 benchmark source, SHA-256 `1cd025b70f31d3e065ea8c19943db90c65560d89eceacd19ad00991a88015726`. It preserves the 24 model-facing actions, original context-edit journal entries, exact-model effort grants, native task/tool selection and native template marker. No fork, provider rewrite, new model inference, automatic reflection or separate memory backend.

## Installation (Windows PowerShell)

Close OMP first. Extract the archive to a **stable directory** (a linked plugin must remain there). The ZIP has a flat root containing `package.json`, `src/`, `Install-Freehand.ps1`, etc.

```powershell
$zip = "$HOME\Downloads\omp-freehand-v40-plugin.zip"
$dest = "$HOME\Downloads\omp-freehand-v40-plugin"
Expand-Archive -LiteralPath $zip -DestinationPath $dest
Set-Location $dest
node scripts/build-standalone.mjs
npm test
```

Node 22.16+ is required for the supplied local test scripts (experimental TypeScript stripping). OMP executes the TypeScript plugin natively; there are no npm runtime dependencies and no `npm install` requirement. Native link/settings support is host-dependent: we inspected current upstream public source, but could not retrieve and execute the exact installed v19.4.9 distribution in this environment.

Inspect a preview of the installer; only proceed if the legacy path is correct:

```powershell
.\Install-Freehand.ps1 -WhatIf
.\Install-Freehand.ps1
```

If your old standalone has another filename, pass `-LegacyExtension <absolute path>` and, for non-default profiles, `-AgentDir <actual agent directory>`. Remove/disable any other Freehand copies from native `/extensions` or discovery paths yourself. The installer moves only the explicitly selected recognized Freehand file into an external backup directory; it never modifies `freehand-profile.json`. It uses `omp plugin link`, not a custom installer. A failed or partial link leaves the backup safely outside discovery; inspect the native plugin manager before restoring it. On Windows, if execution policy blocks PowerShell scripts, use the manual commands below instead of weakening system security.

Manual alternative: move your old standalone extension out of the `extensions` directory, then `omp plugin link <absolute package folder>`. Verify `omp plugin list`. Use `omp plugin doctor` to diagnose native installation. Linux/macOS use the same native link command, with their actual paths and a manual backup. Never load plugin and standalone at once.

## Native settings and session control

In Tern, run `/freehand settings` in a fresh OMP session. Click a choice directly in the Freehand form, or click `+N` to show the rest. Each choice explains what it does; `Inherit` leaves that preference to the previous layer. Submit the form to review each changed setting as **before → after**, then confirm to save to OMP's user preferences for `omp-freehand` and reload Freehand. This replaces session-only Freehand changes; project overrides still take precedence. Discovery changes require an OMP restart.

OMP 19.4.9's built-in Tern `/settings` → Plugins → Installed page can show a plugin's current enum value (such as `inherit`) without offering a working picker. Freehand's editor does not use that page. In the terminal settings view you can still press Enter on the enum row, or use the native CLI:

```powershell
omp plugin config list omp-freehand --json
omp plugin config set omp-freehand preset balanced
omp plugin config set omp-freehand telemetry ui
omp plugin config set omp-freehand telemetryInterval 8
```

Restart OMP or use `/freehand settings reload`. Discovery changes require restart. This package's manifest declares actual OMP plugin setting schema fields (not invented keys in core `config.yml`). `doctor` confirms whether the runtime consumes them through the exported native loader or the native `plugin config list ... --json` fallback. CLI fallback runs only at startup/reload, never on every turn. It uses a known `omp(.exe)` executable; an explicit `OMP_FREEHAND_NATIVE_CLI=1` opts into PATH fallback if necessary. For explicit `--profile` launches with uncertain CLI scope, that fallback is refused. No raw native lockfile edits.

If neither native reader is available, V40 falls back to legacy profile/session controls; native settings may still be listed but cannot be applied through Freehand. Check `/freehand doctor`. The settings snapshot is not live-polled.

Every setting is explained where you change it. `/freehand settings` shows what each setting does and what every choice changes, the confirmation lists the effect of each change before saving, and `/freehand configure` and `/freehand preset` show a short description beside every value. `omp plugin config list omp-freehand` prints the same full text. The table below is a summary.

| Preference | Default | Purpose |
|---|---|---|
| preset | inherit | Preserve V36 saved preferences. stock / native / balanced / autonomous / raw / freehand / hybrid / off are explicit presets; `stock` keeps Freehand out of the session entirely. |
| agents | main | Where Freehand applies and, optionally, each agent's preset: `main=freehand,task=hybrid,scout=stock`. Unlisted agents stay stock. |
| models | (empty) | Per-model presets: `*deepseek-v4.1-flash*=stock,*opus-5.5*=freehand`. Beats the agent's preset. |
| promptMode | inherit | normal / minimal / freehand / raw / descriptive override. Explicit native template takes precedence. |
| toolProfile | inherit | native / hybrid / bash / off. Existing restricted legacy toolset cannot be silently widened. Exact custom lists remain legacy/session. |
| skillMode | inherit | catalog / full / off (off applies to the descriptive prompt) |
| memoryMode | inherit | native / lean; only hybrid tool exposure; native backend untouched |
| telemetry | inherit | manual / auto / adaptive / ui / meter. Adaptive adds a pulse only on a trigger; UI-only adds no model context; meter adds one neutral line, no advice. |
| telemetryInterval | 8 | Integer 1–128 observed completed turns (meter defaults to 1 unless set) |
| promptProjectContext | true | Descriptive prompt keeps project/user context (AGENTS, rules, workstation, memories) |
| cues | inherit (on) | off: no appended Freehand policy line and no advice in pulses |
| contextAccess | inherit (tool) | tool: `freehand_context` only · file: editable transcript file only (tool hidden) · both |
| transcriptScope | inherit (safe) | safe: shorten/drop tool results, omit whole tool-call groups, notes · full: also shorten user/assistant text and move notes |
| compaction | inherit (native) | freehand: fixed `contextWindow-16384` token threshold · last-resort: percent `compactionReserve` · both disable idle compaction and pin cache warming to keepalive |
| ttsr / intentTracing | inherit (native) | off: session-only `ttsr.enabled=false` / `tools.intentTracing=false` |
| bashOutput | inherit (native) | raw: disable the shell minimizer and `tools.outputMaxColumns` |
| autoPrune | inherit (native) | off: disable `compaction.supersedeReads` and `compaction.dropUseless`; presets keep native |
| meterStyle | inherit (percent) | freehand / percent (current compact format) |
| editTiming | inherit (immediate) | immediate / cache-aware |
| compactionReserve | 95 | Context percent (50–99) at which last-resort lets OMP compact |
| contextEditing | inherit | enabled / paused; originals retained |
| discovery | inherit | essential / discoverable (startup). Env 1/0 wins. |
| statusIndicator | true | Compact UI-only status |
| quietStartup | true | Suppress routine startup notification |
| promptCache | true | Bounded exact verified prompt/skill projection cache |

Precedence: existing validated V36 profile (exact model row if scoped) → explicit native preset → explicit native fields → current session slash commands. Native fields never authorize reasoning, assistant editing or dynamic tools. Unmatched saved model scopes remain off; a saved off profile remains off until explicitly changed by the user. Native preset cannot silently widen a restricted legacy profile. Native settings reload replaces session-only preference changes with saved/native preferences, so use it intentionally. Native plugin disable is managed by OMP.

### Existing profile migration

V40 reads the same v1 profile JSON in the **active native agent directory** when the public resolver is available. For a default scope, it can use the existing default `~/.omp/agent/freehand-profile.json`, or explicit absolute `PI_CODING_AGENT_DIR`. If a non-default scope is ambiguous, no global profile is read/written. The original profile and context journal are not deleted, migrated automatically into global settings, or reformatted.

Optional preview for a **global** profile:

```powershell
node --experimental-strip-types scripts/migrate-profile.mjs --profile-file "$HOME\.omp\agent\freehand-profile.json"
```

Add `--apply` only after reviewing the preview and verifying native plugin link. Existing explicit native fields are skipped; the script stops on failure (native CLI writes are not transactional). Model-scoped profile collections are not flattened; they remain in the legacy file. Effort grants, exact custom tools and all other authorizations remain in their original user-approved scope. You can also simply leave native settings at `inherit` forever. `/freehand profile save model` continues saving the v1 legacy model row; native settings may override preference fields later. UI-only mode and telemetry interval are native preferences, not new legacy JSON fields.

### Control center

`/freehand` or `/freehand menu` opens a native selection menu where interactive UI is available. Existing slash commands still work. Headless mode falls back to text status. No timers, arbitrary keyboard overrides, header/footer replacement, automatic prompts or persistent UI logs.

| Command | Function |
|---|---|
| `/freehand doctor` | Native API availability, settings transport, profile location, discovery request |
| `/freehand settings` | Open the interactive persistent plugin settings editor |
| `/freehand settings status` | Show applied settings and diagnostics without opening the editor |
| `/freehand settings reload` | Explicit saved/native settings reload |
| `/freehand configure` | Native choices for session preferences and explicit effort grants |
| `/freehand preset <name>` | This session only: `stock`, `native`, `balanced`, `autonomous`, `raw`, `off`, `freehand`, `hybrid`; beats agent and model rules. `auto` returns to the rules. No new effort grant |
| `/freehand agents <list>` / `/freehand models <rules>` | Override the saved `agents` / `models` for this OMP process; running sessions switch at their next prompt. `reset` returns to saved settings; `models none` clears the rules |
| `/freehand preset balanced` | Minimal prompt, native tools, catalog skills, compact auto telemetry; no new effort grant |
| `/freehand preset autonomous` | Freehand prompt; same native tool preservation; no new grant |
| `/freehand preset raw` | Raw prompt; same native tool preservation; no new grant |
| `/freehand preset native` | Normal prompt and full skills, manual telemetry |
| `/freehand explore` | Turn/batch groups, bounded original previews, history search, confirmed exact overlay restore |
| `/freehand telemetry ui` | Widget only; no model-facing pulse |
| `/freehand telemetry interval 8` | Session cadence |
| `/freehand statusbar off` | Hide Freehand status |
| `/freehand perf` | Local prompt/cache work, tool calls, and unresolved cleanup episodes; not token savings |
| `/freehand effort max` | Explicit exact-model permission; no automatic effort change, no cost cap |
| `/freehand assistant off` | Experimental assistant overlays remain off |
| `/freehand profile save model` | Bind the current session settings to this exact model; other models stay stock OMP |
| `/freehand preset freehand` | Descriptive prompt, bash only, transcript file, meter, no cues, last-resort compaction |
| `/freehand preset hybrid` | Same with the hybrid tool profile and both tool and file context access |
| `/freehand prompt descriptive` · `prompt context on/off` · `skills off` | Descriptive prompt controls |
| `/freehand access tool/file/both` · `transcript` · `transcript safe/full` | Context surface and transcript scope/status |
| `/freehand telemetry meter` · `cues on/off` | Neutral meter; policy line and advice on/off |
| `/freehand compaction native/last-resort` · `compaction reserve 90` · `compaction` | Compaction policy and status (deferrals, last trigger) |

For your previously successful L-like configuration, use `balanced` and `auto` telemetry, then explicitly grant effort if desired. UI-only telemetry is an alternative for user visibility, **not** equivalent to the L benchmark condition.

### Giving the model a useful cue

Choose **Tool discovery → Essential** and restart OMP if discovery changed. `/freehand discovery` reports the registered mode and whether OMP selected the tool; it does not prove the provider received it as a direct tool. **Discoverable** asks OMP to put it behind native tool discovery, which adds a lookup. In the main session, choose **Telemetry → Adaptive** to send an actionable cue only when pressure, a cold-cache model switch, or large reclaimable output warrants it. **UI only** shows a widget but does not cue the model; **Manual** waits for an explicit request.

For a trial, use similar sessions with the same model and tool exposure, vary adaptive vs. manual telemetry, and review `/freehand perf` for read-only calls and unresolved cleanup episodes. A `pulse`, `help`, or `inspect` is useful but does not reclaim context. Repeated observations of one actionable backlog count once, including when auto-compaction checks it. A cue never edits results on its own, and no counter establishes why the model skipped it or how many tokens an edit would save.

### Freehand mode (descriptive prompt, transcript file, meter)

Modelled on [microsoft/FreeHand](https://github.com/microsoft/FreeHand): a short runtime-only prompt, a shell, a history the model edits as a file, and a neutral meter. Every piece is a separate setting; `/freehand preset freehand` (or `hybrid`) turns them on together. The FreeHand paper reports stock harnesses ahead on lower-tier models and FreeHand ahead on frontier models, so pick presets per model and per agent.

Each session resolves its preset in this order:

1. `/freehand preset <name>` for that session.
2. Outside `agents`: stock OMP.
3. The first matching `models` rule. A pattern matches the whole `provider/model` or the model id, case-insensitive; `*` matches anything.
4. The agent's own `agents` entry (`main=…`, `task=…`); subagents fall back to `all=…`.
5. The global `preset`. With `inherit`, saved profiles apply as before, including `/freehand profile save model` bindings.

```sh
omp plugin config set omp-freehand agents "main=freehand,task=hybrid,scout=stock"
omp plugin config set omp-freehand models "*deepseek-v4.1-flash*=stock,*opus-5.5*=freehand"
```

A model rule never widens `agents`: `reviewer` stays stock above even on Opus. Switching models re-resolves at the next prompt; a session that becomes stock gets its native tools, prompt and settings back, and one that leaves stock starts Freehand fresh. Stock sessions have no Freehand tool, overlays, meter or UI, and inherited prompt-setting overrides are neutralized for them; `/freehand` there still offers `preset`, `agents`, `models` and `settings`.

- **Prompt** (`promptMode=descriptive`): replaces OMP's harness rules with a ~200-word runtime description; project/user context and the skill catalog are kept unless switched off. In descriptive mode the plugin writes `freehand-system-prompt.md` beside the transcript and registers one exact `systemPromptTemplates` entry (the lowercased `provider/id`), merged into the current record so other model templates survive; the override is restored on off/shutdown. If the native registry or template write is unavailable it falls back to per-turn replacement, and `/freehand status` or `doctor` names the active route. An unrecognized base prompt is left unchanged (`/freehand prompt` shows the status). `skills off` adds a session-only native `skillful=false` override (skills stay loadable via `skill://`); OMP applies it at the next base-prompt rebuild.
- **Transcript file** (`contextAccess=file|both`): written after every turn beside the session's other artifacts and named in the prompt as `local://freehand-transcript.json` (a temp path is used only when the session has no artifacts dir, e.g. `--no-session`; in-scope subagents get their own `freehand-transcript.<agent>.json`). Edits are adopted before the next request and at turn end, journaled as reversible overlays (originals kept), and survive restart. Invalid edits are rejected whole and reported in the meter line; the file is then rewritten to the current state. If the provider rejects the next request (HTTP 400/413/415/422, invalid request, tool pairing or validation errors), the adopted edit is reverted and the meter reports it; rate limits, 5xx, network errors and aborts revert nothing. Real messages are never reordered; tool calls and their results are omitted together. With `editTiming=cache-aware`, an edit whose prompt-cache rebuild would take more than ~10 requests to pay back is deferred (and reported) until the cache is cold or the edit becomes cheap; `immediate` applies every edit at once, like FreeHand.
- **Meter** (`telemetry=meter`): one line per interval, delivered through OMP's native `tool_result` additionalContext channel (deduplicated to one developer message per batch); a final reply without tool calls gets its line with the next prompt. `meterStyle=freehand` (preset default) uses FreeHand's format, `[harness] turn 12 | context 84,000 / 1,000,000 tokens | total in 1,000,000 (cached 710,000) out 44,120 | $0.84 | 6.2 min elapsed`: cumulative 1-based turns, the last request's input tokens, cumulative billed input with its cached share and output, cost only when known, elapsed time from the session header. `percent` keeps the compact `[meter] turn 12 | ctx 84k/1M (8.4%) | tok 1.2M cached 71% | $0.84 | 6m12s`.
- **Compaction** (`compaction=freehand|last-resort`): `freehand` (preset default) sets a session-only fixed `compaction.thresholdTokens = contextWindow - 16384`, read from the model or OMP's context breakdown and recomputed on model change; an unknown window falls back to `last-resort` and is reported. `last-resort` keeps the percent `compactionReserve`. Both disable `compaction.idleEnabled`, neutralize enabled per-model thresholds, and pin `providers.cacheWarmingStrategy=keepalive` so OMP's auto cache warmer cannot compact a long tool call past the policy. Manual `/compact` and overflow recovery stay native (`compaction.enabled` is untouched). All overrides are restored on plugin off, mode change or session shutdown.
- **Reminders** (`reminders=native|off`): `off` sets session-only `todo.reminders=false` and `todo.midRunNudges=off`; `native` leaves both alone. **TTSR** (`ttsr=native|off`), **intent tracing** (`intentTracing=native|off`), **bash output** (`bashOutput=native|raw`: disables the shell minimizer and line cap), and **auto-prune** (`autoPrune=native|off`: disables OMP stale-read supersede and useless-result pruning) follow the same pattern. The `freehand` and `hybrid` presets set TTSR/intent tracing off, bash output raw, reminders off, the FreeHand meter style and immediate edit timing, but keep auto-prune **native**: OMP's cache-aware pruning saves cost; `off` is FreeHand-pure, where only the model prunes.

## Performance and scope

- Exact one-entry prompt projection cache (bounded input/skill snapshots; compares values, never just object identity). Mutated base/skill text invalidates the hit. Cache miss cost and hit rate are workload-dependent. No provider prompt-cache claims.
- One pass through active messages; combined branch ambiguity/edit scan; skip assistant transformation pass when no candidates. No cached mutable session journal, no polling.
- Read-only help, prompt, skills, breakdown, pulse, models and effort avoid branch reads. Heavy tree accounting remains on demand. Native status update is deduplicated; UI-only telemetry does no work in headless mode.
- Session-only native overrides (compaction threshold/idle/cache warming, TTSR, intent tracing, bash output limits, auto-prune, prompt skill listing, descriptive `systemPromptTemplates`, todo reminders/nudges) are restored on plugin off, mode change or session shutdown; no persisted OMP setting is written. Provider permissions, native memory backend, user/project rules, task scaffold and billing are unchanged. Recursive usage coverage remains incomplete where OMP/provider journals lack data. Native Shake remains upstream-blocked.

Run `npm test` (146 automated local tests, exact V36 parity and mock host); `npm run bench:local` (synthetic local CPU only). See `docs/local-perf-results.json`. These are not live OMP, provider, Windows TUI or RPC integration tests. The included acceptance checklist is `docs/LIVE_TEST.md`; upstream contract drafts are `docs/UPSTREAM.md` (not submitted). No statistically valid model performance claim is made.

## Standalone and rollback

`dist/omp-freehand-v40.ts` is deterministically generated from the same modules, with native plugin settings disabled by default because it is not installed as a plugin. `/freehand` control center, cache, status and legacy profiles still work. Build with `node scripts/build-standalone.mjs`. If native plugin installation fails, use standalone **instead**, after disabling the plugin and removing other Freehand copies. Do not copy the complete source directory into native extension auto-discovery.

To roll back, close OMP and use `omp plugin disable omp-freehand`; verify the native plugin is disabled, restore the original backed-up standalone file to its original path, restart. The `Rollback-Freehand.ps1` script performs this sequence with an explicit backup path and refuses to overwrite an existing target. If native disable is unsupported/fails, resolve it in the native plugin manager first. Legacy profile/history compatibility is preserved; any native plugin settings remain managed by OMP. No automatic update, uninstall or upstream mutation has been performed.
