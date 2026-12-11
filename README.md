# OMP Freehand 0.40.1 — native-first integration

V40 is derived from the exact V36 benchmark source, SHA-256 `1cd025b70f31d3e065ea8c19943db90c65560d89eceacd19ad00991a88015726`. It preserves the 24 model-facing actions, original context-edit journal entries, exact-model effort grants, native task/tool selection and native template marker. No fork, provider rewrite, new model inference, automatic reflection or separate memory backend.

OMP remains the runtime. Freehand adds prompt projection, reversible context overlays, a native transcript file, resource reporting, an optional completion gate, and optional progress/context reminders that ride on existing requests; model calls and provider/ACP/web/MCP surfaces, permissions and approvals, retry/fallback, compaction, task/subagent execution and all rendering stay native.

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

## Recovery outside a session

If OMP won't start or the session won't respond, open a separate terminal in the **affected project**. Use the installed package's path (Node.js and `omp` on `PATH`):

```text
node "<Freehand folder>/scripts/freehand.mjs" status
node "<Freehand folder>/scripts/freehand.mjs" disable
```

Restart OMP after disabling. This stops the **managed Freehand plugin** from loading; it does not delete saved settings, profiles, or sessions. To restore it, run the same command with `enable` and restart (unless the project also disables it). For a named OMP profile, put `--profile NAME` before the subcommand to target that profile instead.

Use `preset native` to save a conservative default or `preset stock` to save an inactive default. A default is **not** a kill switch: agent and model rules can still win. `status` reports what OMP has saved or resolved for this directory, not what's live in a running session. Advanced edits are available via `omp plugin config …` from the same terminal.

Without Node, use `omp plugin disable omp-freehand` or `omp plugin enable omp-freehand` directly. If the plugin manager is also blocked or Freehand was installed as a standalone extension, start `omp --no-extensions` for a one-off recovery session. Don't pass `-e` for the broken extension. This bypasses all auto-discovered extensions for that launch, not just Freehand.

## Native settings and session control

**Unified settings workspace.** When the interactive TUI custom screen is available, bare `/freehand` opens the fullscreen, fixed-viewport workspace; `/freehand settings` is an alias. Tabs are **1 Targets | 2 Presets | 3 Config | 4 Advanced**. The `Selected:` target banner and `Active session:` summary remain visible on every tab.

- **1 Targets** — Opens in **Roles** (`[Roles] / Models`); use `r Roles · m Models` or arrows to switch. The `default` OMP model role is selected first and shown with its saved Freehand preset badge; `?` details explain what the role and badge mean, without a redundant `[default]` marker. Models keep the current model first, then configured-unlisted and discovered entries; `[unlisted]` remains on other unlisted targets. `Enter` selects a target and opens **2 Presets**, whose first choice is **Edit current config**.
- **2 Presets** — saved custom combinations and fifteen permanent built-ins, with a practical description followed by technical details, without separate headings. `Enter` on **Edit current config** opens **3 Config** for the selected target; `Enter` on a preset opens its draft in **3 Config**. Nothing is saved until you review and save the draft. Rename custom presets with `r`; delete with `d` / `x` when unreferenced and unpinned.
- **3 Config** — the selected Model or Role's embedded feature editor. Save a confirmed target config, use `C` to save the current draft as a named preset, or reset the target to inherit.
- **4 Advanced** — This session (full explanation, session-only preset choices with review, confirmed resets for active live overrides, meter details, transcript review/rollback, range summary, and completion check), Diagnostics, raw settings and routing rules, Reload, and confirmed reset of all Model and Role configs.

Search with `/` on Targets and Presets; use `?` for scrollable details. The centered workspace viewport follows the focused row and stays readable on wide terminals; the target list grows to fit longer labels and preset badges while preserving room for details. Saving a config does not change OMP's own model assignments.

**Precedence: Model > Role > Inherit.** A session override wins first; otherwise an exact Model config beats an exact OMP Role config, and they never merge. Exact configs beat routing rules; without an exact config, matching model/agent rules and then the global preset apply.

**Option A (clean inherit default).** When no exact Model or Role config, routing rule, explicit global preset, or explicit global feature override applies, an unassigned session runs stock OMP untouched. Exact Model or Role configs activate Freehand only for their targets; other targets follow their own routing and remain stock when no Freehand setting applies.

**The embedded feature editor.** `Tab` / `Shift+Tab` move between feature sections. On **3 Config**, digits `1`–`4` switch workspace tabs; a clean draft switches immediately, while unsaved edits offer Keep editing, Review & save, Discard & switch, or Save as preset. `↑` / `↓` move through rows, `←` / `→` change values, `Enter` opens a picker or number field, `Del` resets the row, and `/` searches settings.

- **S** opens Review with before/after diffs, inactive-parameter notes, and precedence warnings; `Enter` confirms and saves once. With no changes, the editor stays open.
- **C** saves the current draft as a named preset; it does not save the target config.
- **X** removes the exact target config so the Model or Role inherits routing again. Even a config with zero overrides shadows routing until removed.
- **Esc** returns to Presets when clean, or opens the dirty guard when edits are unsaved.
In number entry, type or paste digits and press `Enter`; `Del` clears the text, and `Enter` with no text uses the default. Bracketed paste is isolated to search and number entry and never triggers shortcuts.

**Feature sections.** The editor opens on Tools & prompt; `Tab` moves between sections:

- **Tools & prompt**: tool access, prompt style, project context, skill list, memory tools, bash output.
- **Context editing**: context access, transcript scope, context edits, edit timing, policy cues.
- **Compaction**: compaction, last-resort reserve, auto-prune.
- **Telemetry & display**: telemetry, meter style, pulse interval, pressure threshold, status bar, quiet startup.
- **Reminders**: progress updates, silent turns/seconds, max reminders, context reminders, context reminder interval.
- **OMP behavior**: OMP's own TODO reminders, TTSR, intent tracing, prompt cache.

**Help follows the highlighted row.** Details are scrollable. Built-in preset previews show the practical description first, then the technical details and any effective feature values; role and model details explain bindings and shadowing.

**RPC and headless hosts.** When RPC does not provide the custom screen, interactive dialogs offer the same target and preset actions, including Apply a preset, Edit features, Save as a preset, and Reset to inherit. Headless sessions have no menus. `/freehand` prints text status, and `/freehand settings` points to `/freehand explain` when an interactive session is unavailable.

OMP's own Plugins settings page can show a plugin's enum value (such as `inherit`) without a working picker, and Freehand's editor does not use that page. Change plugin settings in Freehand's screens, or with the CLI:

```powershell
omp plugin config list omp-freehand --json
omp plugin config set omp-freehand preset balanced
omp plugin config set omp-freehand telemetry ui
omp plugin config set omp-freehand telemetryInterval 8
```

Restart OMP or use `/freehand settings reload`. Discovery changes require restart. This package's manifest declares actual OMP plugin setting schema fields (not invented keys in core `config.yml`). `doctor` confirms whether the runtime consumes them through the exported native loader or the native `plugin config list ... --json` fallback. CLI fallback runs only at startup/reload, never on every turn. It uses a known `omp(.exe)` executable; an explicit `OMP_FREEHAND_NATIVE_CLI=1` opts into PATH fallback if necessary. For explicit `--profile` launches with uncertain CLI scope, that fallback is refused. No raw native lockfile edits.

If neither native reader is available, Freehand falls back to legacy profile/session controls; native settings may still be listed but cannot be applied through Freehand. Check `/freehand doctor`. The settings snapshot is not live-polled.

Every setting is explained where you change it. `/freehand settings advanced` shows what each setting does and what every choice changes, the confirmation lists the effect of each change before saving, and `/freehand configure` and `/freehand preset` show a short description beside every value. `omp plugin config list omp-freehand` prints the same full text. The table below is a summary.

| Preference | Default | Purpose |
|---|---|---|
| preset | inherit | Option A leaves an unassigned session on stock OMP when no exact config, rule, explicit global preset, or explicit global feature override applies. Eleven built-in presets are permanent; `stock` keeps Freehand out of the session. |
| agents | main | Where Freehand applies and, optionally, each agent's preset: `main=freehand,task=hybrid,scout=stock`. Unlisted agents stay stock. |
| models | (empty) | Per-model presets: `@smol=stock,*opus-5.5*=freehand`. Beats the agent's preset. |
| customPresets | (empty) | Named combinations of built-in presets and feature overrides. Manage them in **2 Presets**; use them in routing rules or for a session-only preset. |
| promptMode | inherit | normal / minimal / freehand / raw / descriptive override. Explicit native template takes precedence. |
| toolProfile | inherit | native / hybrid / bash / off. Existing restricted legacy toolset cannot be silently widened. Exact custom lists remain legacy/session. |
| skillMode | inherit | catalog / full / off (off applies to the descriptive prompt) |
| memoryMode | inherit | native / lean; only hybrid tool exposure; native backend untouched |
| telemetry | inherit | manual / auto / adaptive / ui / meter. Adaptive adds a pulse only on a trigger; UI-only adds no model context; meter adds one neutral line, no advice. |
| telemetryInterval | 8 | Integer 1–128 observed completed turns (meter defaults to 1 unless set) |
| promptProjectContext | true | Descriptive prompt keeps project/user context (AGENTS, rules, workstation, memories) |
| cues | inherit (on) | off: no appended Freehand policy line and no advice in pulses |
| progressUpdates | inherit | Progress reminders during long silent stretches on an existing request: `inherit` follows the selected preset (see Preset spectrum), `on`/`off` set it for that config. Main interactive sessions only — never headless or subagents |
| progressSilentTurns | 5 | Integer 1–128: consecutive silent assistant responses before a progress reminder |
| progressSilentSeconds | 60 | Integer 1–600: seconds elapsed with at least one silent response before a progress reminder |
| progressMaxReminders | 3 | Integer 1–10: most consecutive progress reminders per user request; each reminder re-arms the turn and time counts |
| contextReminders | inherit | off / adaptive / periodic: `inherit` follows the selected preset (see Preset spectrum); `periodic` is opt-in only, never a preset default. Active main sessions only — nothing in stock/off sessions or while context editing is paused |
| contextReminderInterval | 16 | Integer 1–128: completed assistant tool rounds between periodic context reminders (a round may hold several tools; individual tools are not counted) |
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
| statusIndicator | true | `FH:` shows the active session preset, or the prompt style when inherited. Exact configs show a matching saved preset or the base plus its override count. |
| quietStartup | true | Suppress routine startup notification |
| promptCache | true | Bounded exact verified prompt/skill projection cache |

Session overrides win over exact Model configs, which win over exact Role configs; exact configs never merge and beat routing rules. Without an exact config, matching model/agent routing and then the global preset apply. With `inherit` and no exact config, routing rule, explicit global preset, or explicit global feature override, Option A leaves the session on stock OMP untouched. For fields a selected preset does not define, saved global feature values still apply. `toolProfile=off` remains a safety floor. These layers never grant reasoning, assistant editing or dynamic tools, widen a restricted legacy tool profile, or turn on a saved-off profile. Native settings reload replaces session-only preference changes with saved/native preferences, so use it intentionally. Native plugin disable is managed by OMP.

### Existing profile migration

V40 reads the same v1 profile JSON in the **active native agent directory** when the public resolver is available. For a default scope, it can use the existing default `~/.omp/agent/freehand-profile.json`, or explicit absolute `PI_CODING_AGENT_DIR`. If a non-default scope is ambiguous, no global profile is read/written. The original profile and context journal are not deleted, migrated automatically into global settings, or reformatted.

Optional preview for a **global** profile:

```powershell
node --experimental-strip-types scripts/migrate-profile.mjs --profile-file "$HOME\.omp\agent\freehand-profile.json"
```

Add `--apply` only after reviewing the preview and verifying the native plugin link. Existing explicit native fields are skipped; the script stops on failure (native CLI writes are not transactional). Effort grants, exact custom tools, and all other authorizations remain in their original user-approved scope. You can also leave native settings at `inherit` indefinitely. UI-only mode and telemetry interval are native preferences, not new legacy JSON fields.

### Control center

In an interactive TUI session, bare `/freehand` opens the fullscreen settings workspace. `/freehand menu` explicitly opens the native control-center menu with the same **This session** actions as **4 Advanced**; `/freehand settings` is a workspace alias. Existing slash commands continue to work. If the custom TUI is unavailable, RPC retains its native-dialog fallback and headless mode retains text status. No arbitrary keyboard overrides, header/footer replacement or persistent UI logs, and progress/context reminders never start a new request or model call — they ride on the next existing one (see Progress and context reminders).

| Command | Function |
|---|---|
| `/freehand doctor` | Native API availability, settings transport, profile location, discovery request |
| `/freehand menu` | Quick **This session** actions: meter details, transcript review/rollback, range summary, and completion check; same actions as **4 Advanced**. |
| `/freehand settings` | Workspace alias: open the Model and Role targets, config drafts, preset combinations, session details, diagnostics, and maintenance. |
| `/freehand configs` | Open **1 Targets** to configure an exact Model or OMP Role. |
| `/freehand presets` | Open **2 Presets** to inspect built-ins and manage saved combinations. |
| `/freehand guide` | Try a preset for this session after reviewing its tradeoffs |
| `/freehand explain` | Explain which preset won, what is applied, and relevant tradeoffs |
| `/freehand settings advanced` | Open **4 Advanced** for **This session** actions (meter details, transcript review/rollback, range summary, completion check), diagnostics, saved settings, and routing rules |
| `/freehand settings status` | Show applied settings and diagnostics without opening the editor |
| `/freehand settings reload` | Explicit saved/native settings reload |
| `/freehand configure` | Native choices for session preferences and explicit effort grants |
| `/freehand preset <name>` | This session only: `stock`, `native`, `balanced`, `autonomous`, `raw`, `off`, `freehand`, `hybrid`; overrides Model/Role configs and routing. `auto` returns to them. No new effort grant |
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
| `/freehand preset freehand` | Pure Freehand trial: descriptive prompt, Bash and native OMP session tools, transcript file, meter and near-limit compaction |
| `/freehand preset hybrid` | Same with the hybrid tool profile and both tool and file context access |
| `/freehand prompt descriptive` · `prompt context on/off` · `skills off` | Descriptive prompt controls |
| `/freehand access tool/file/both` · `transcript` · `transcript safe/full` | Context surface and transcript scope/status |
| `/freehand telemetry meter` · `cues on/off` | Neutral meter; policy line and advice on/off |
| `/freehand compaction native/last-resort` · `compaction reserve 90` · `compaction` | Compaction policy and status (deferrals, last trigger) |

For your previously successful L-like configuration, use `balanced` and `auto` telemetry, then explicitly grant effort if desired. UI-only telemetry is an alternative for user visibility, **not** equivalent to the L benchmark condition.

### Giving the model a useful cue

Choose **Tool discovery → Essential** and restart OMP if discovery changed. `/freehand discovery` reports the registered mode and whether OMP selected the tool; it does not prove the provider received it as a direct tool. **Discoverable** asks OMP to put it behind native tool discovery, which adds a lookup. In the main session, choose **Telemetry → Adaptive** to send an actionable cue only when pressure, a cold-cache model switch, or large reclaimable output warrants it. **UI only** shows a widget but does not cue the model; **Manual** waits for an explicit request.

For a trial, use similar sessions with the same model and tool exposure, vary adaptive vs. manual telemetry, and review `/freehand perf` for read-only calls and unresolved cleanup episodes. A `pulse`, `help`, or `inspect` is useful but does not reclaim context. Repeated observations of one actionable backlog count once, including when auto-compaction checks it. A cue never edits results on its own, and no counter establishes why the model skipped it or how many tokens an edit would save.

### Progress and context reminders

Freehand has two optional, passive reminders, separate from OMP's own TODO reminders (`reminders=native|off`, below) and from telemetry cues/pulses (`cues` and the telemetry settings above). They never start a new model call, never stop work early, and are only attached to the next existing request. Turning one on or off does not change the others, and these six settings do not change tools, permissions, routing or effort grants.

**Progress updates** (`progressUpdates`, with `progressSilentTurns`, `progressSilentSeconds` and `progressMaxReminders`) work only in the main interactive session — never headless or in subagents. Per user request, a reminder fires after 5 consecutive silent assistant responses or 60 seconds elapsed with at least one silent response, up to 3 consecutive reminders; each reminder re-arms both counts. Visible, nonblank assistant text resets the silence and the cap; tool output and thinking alone neither count as a visible update nor reset it. The reminder asks for a brief, useful update in your language — findings or blockers so far — with no internal reasoning, no filler “still working” text, and no early stop.

**Context reminders** (`contextReminders`, with `contextReminderInterval`) work only in the active main session, never in stock/off sessions and not while context editing is paused. **Adaptive** reminds only when at least 8k tokens (or 2% of the window, if larger) of stale output can be removed and the cleanup pays for its cache rebuild: the cache is cold, pressure reaches the telemetry threshold, or the rebuild repays within the expected remaining requests (at least 10, about as many as the session has made). The reminder then states the measured cost; without catalog prices it says `at typical cache prices`. **Periodic** — opt-in only, never a preset default — fires every 16 completed assistant tool rounds by default (rounds, not individual tools). A context reminder is suppressed when the same batch already carries a model-facing cleanup hint, so the two never duplicate each other.

### Freehand mode (descriptive prompt, transcript file, meter)

Modelled on [microsoft/FreeHand](https://github.com/microsoft/FreeHand): a short runtime-only prompt, a shell, a history the model edits as a file, and a neutral meter. Every piece is a separate setting; `/freehand preset freehand` (or `hybrid`) turns them on together. The FreeHand paper reports stock harnesses ahead on lower-tier models and FreeHand ahead on frontier models, so pick presets per model and per agent.

Each session resolves its preset in this order:

1. `/freehand preset <name>` for that session.
2. An exact Model config, then an exact OMP Role config. Model configs always win and never merge with Role configs.
3. If no exact config applies, the first matching `models` rule, then the agent's `agents` entry (`main=…`, `task=…`); subagents can fall back to `all=…`. A session outside `agents` scope stays stock unless an exact target config or session override applies.
4. The global `preset` and explicit global feature overrides.

With the global preset unset or `inherit`, no exact config or routing rule, and no explicit global feature override, Option A runs stock OMP untouched.

```sh
omp plugin config set omp-freehand customPresets "lean=freehand+compaction:native+editTiming:cache-aware"
omp plugin config set omp-freehand agents "main=lean,task=hybrid,scout=stock"
omp plugin config set omp-freehand models "@smol=stock,*opus-5.5*=freehand"
```

**Preset spectrum** (`/freehand guide` for a session-only trial; manage saved combinations in **2 Presets**):

| Preset | Starting point | Reminders |
|---|---|---|
| Unchained (`unchained`) | Pure Freehand with no skill list and full transcript edits | Progress off · context off |
| Pure Freehand (`freehand`) | Bash for ordinary file work; native delegation and session tools; short prompt, editable transcript, neutral meter | Progress on · context adaptive |
| Freehand + Basic Tools (`freehand-core`) | Adds direct core file tools and `freehand_context` | Progress on · context adaptive |
| Freehand + Core & Memory (`hybrid`) | `freehand-core` plus OMP memory tools only when OMP offers them (otherwise identical to `freehand-core`) | Progress on · context adaptive |
| Freehand + OMP Tools (`freehand-omp`) | Short Freehand prompt with all OMP tools and native compaction and behavior | Progress on · context adaptive |
| Cost Saver (`economy`) | `freehand-omp` for long sessions on expensive models: cache-aware edit timing holds an edit until it repays its cache rebuild | Progress on · context adaptive |
| Raw (`raw`) | Experimental reduction of OMP prompt rules, with native tools | Progress off · context off |
| Autonomous (`autonomous`) | Neutral workflow language with native tools | Progress off · context off |
| Headless / Automation (`headless`) | Unattended print, RPC or CI runs: neutral workflow prompt, native tools and compaction, cache-aware edits, no telemetry cues | Progress off · context adaptive |
| Lite / Small Model (`lite`) | Small, local or low-context models: core file tools only, minimal prompt, no skill list or memory tools, OMP compaction | Progress off · context off |
| Subagent Worker (`worker`) | For agent rules such as `main=freehand,task=worker,scout=worker`: OMP's tool selection, minimal prompt, no memory tools or telemetry | Progress off · context off |
| Balanced (`balanced`) | Light prompt changes and compact auto telemetry | Progress on · context adaptive |
| Guided OMP (`guided`) | Stock prompt, full skills and native tools; adaptive telemetry when inherited | Progress on · context adaptive |
| Native (`native`) | Stock prompt and tools, plus manual Freehand context editing | Progress off · context off |
| Full OMP (`stock`) | Bypass Freehand for this target or session; no Freehand hooks, prompt edits, or tool overrides | Progress off · context off |

With `progressUpdates=inherit` or `contextReminders=inherit`, reminders follow this column — including the `inherit` and `off` global presets, which are off for both; `periodic` context reminders are never a preset default. Otherwise reminder fields follow the same precedence as other settings above; custom presets and exact Model/Role configs inherit base-preset defaults unless they set these fields themselves. Presets are capability tradeoffs, not proven rankings for any model.

**Built-in presets are permanent and read-only.** **2 Presets** shows their descriptions and any effective feature values alongside saved custom combinations. Preset previews distinguish automatic preset defaults from on-demand actions that remain available after applying a preset — Meter details, the transcript editor/range summary/rollback, images staged through OMP's composer, and the explicitly authorized completion check — which no preset turns on by itself. `Enter` on **Edit current config** opens the selected target's editor in **3 Config**; `Enter` on a preset opens its draft in **3 Config**. Nothing is saved until you review and save the draft. Custom presets are combinations by value, not target bindings. Rename with `r`; delete with `d` / `x` when no saved routing rule or active session pin references the name. Deleting a preset does not change configs previously loaded from it.

To leave OMP in charge of compaction, set **Compaction → Native**. **Inherit** follows the selected preset and saved global feature values. **Auto-prune** is separate; leave it Native as well to keep OMP's pruning settings.

OMP's notes-backed compaction requires `context_notes`, `new_context`, `read` and `grep`. Built-in tool profiles retain those four when the feature is enabled and all four were in OMP's original tool selection. Pure Freehand also retains `task`, `wait`, `yield` and the checkpoint/rewind pair when OMP has enabled them. Ordinary `read` and `grep` are retained only if notes-backed context needs them. An exact custom tool list must include the four explicitly. The active OMP notebook remains in the model's context after rollover; it is not editable in Freehand's transcript file. Check `/freehand compaction` to see the configured flag and missing prerequisites.

**Routing:** use OMP `agents` and `models` rules for dynamic matching, or assign an exact Model/Role config in **1 Targets** for a by-value configuration. For example: `agents=main=freehand,task=guided` and `models=*flash*=freehand-omp`. A matching model rule wins over an agent rule when no exact target config matches. In the routing editor, type `none` to clear model rules; blank fields leave saved values unchanged. A session already using a session-only preset stays on it. Use `/freehand explain` to see the winner; existing sessions can reload saved configs with `/freehand settings reload`. Discovery and permission grants are not captured in target configs or preset combinations.

Separate multiple custom presets with `;`. Each extends one active built-in preset and accepts `+setting:value` overrides. Custom presets cannot contain routing, tool discovery, or permission grants. Use `/freehand status` or `/freehand doctor` to see the chosen preset, source, and matched selector. The settings confirmation and `/freehand doctor` warn about unmatched rules when OMP can report the relevant inventory; warnings do not reject rules for future installations.


A model rule never widens `agents`: `reviewer` stays stock above even on Opus. Switching models re-resolves at the next prompt; a session that becomes stock gets its native tools, prompt and settings back, and one that leaves stock starts Freehand fresh. Stock sessions have no Freehand tool, overlays, meter, UI or progress/context reminders, and inherited prompt-setting overrides are neutralized for them; `/freehand` there still offers `preset`, `agents`, `models` and `settings`.

- **Prompt** (`promptMode=descriptive`): replaces OMP's harness rules with a ~200-word runtime description; project/user context and the skill catalog are kept unless switched off. In descriptive mode the plugin writes `freehand-system-prompt.md` beside the transcript and registers one exact `systemPromptTemplates` entry (the lowercased `provider/id`), merged into the current record so other model templates survive; the override is restored on off/shutdown. If the native registry or template write is unavailable it falls back to per-turn replacement, and `/freehand status` or `doctor` names the active route. An unrecognized base prompt is left unchanged (`/freehand prompt` shows the status). `skills off` adds a session-only native `skillful=false` override (skills stay loadable via `skill://`); OMP applies it at the next base-prompt rebuild.
- **Transcript file** (`contextAccess=file|both`): written after every turn beside the session's other artifacts and named in the prompt as `local://freehand-transcript.json` (a temp path is used only when the session has no artifacts dir, e.g. `--no-session`; in-scope subagents get their own `freehand-transcript.<agent>.json`). Edits are adopted before the next request and at turn end, journaled as reversible overlays (originals kept), and survive restart. Invalid edits are rejected whole and reported in the meter line; the file is then rewritten to the current state. If the provider rejects the next request (HTTP 400/413/415/422, invalid request, tool pairing or validation errors), the adopted edit is reverted and the meter reports it; rate limits, 5xx, network errors and aborts revert nothing. Real messages are never reordered; tool calls and their results are omitted together. With `editTiming=cache-aware`, an edit is deferred (and reported) while the cache is warm unless it touches only the last ~8k tokens or its prompt-cache rebuild pays back within the expected remaining requests (at least 10, about as many as the session has already made; the model's cache-write price is used when known), until the cache is cold or the edit pays off; `immediate` applies every edit at once, like FreeHand.
- **Meter** (`telemetry=meter`): one line per interval, delivered through OMP's native `tool_result` additionalContext channel (deduplicated to one developer message per batch); a final reply without tool calls gets its line with the next prompt. `meterStyle=freehand` (preset default) uses FreeHand's format, `[harness] turn 12 | context 84,000 / 1,000,000 tokens | total in 1,000,000 (cached 710,000) out 44,120 | $0.84 | 6.2 min elapsed`: cumulative 1-based turns, the last request's input tokens, cumulative billed input with its cached share and output, cost only when known, elapsed time from the session header. `percent` keeps the compact `[meter] turn 12 | ctx 84k/1M (8.4%) | tok 1.2M cached 71% | $0.84 | 6m12s`.
- **Compaction** (`compaction=freehand|last-resort`): `freehand` (preset default) sets a session-only fixed `compaction.thresholdTokens = contextWindow - 16384`, read from the model or OMP's context breakdown and recomputed on model change; an unknown window falls back to `last-resort` and is reported. `last-resort` keeps the percent `compactionReserve`. Both disable `compaction.idleEnabled`, neutralize enabled per-model thresholds, and pin `providers.cacheWarmingStrategy=keepalive` so OMP's auto cache warmer cannot compact a long tool call past the policy. Manual `/compact` and overflow recovery stay native (`compaction.enabled` is untouched). All overrides are restored on plugin off, mode change or session shutdown.
- **OMP's own TODO reminders** (`reminders=native|off`): `off` sets session-only `todo.reminders=false` and `todo.midRunNudges=off`; `native` leaves both alone. These native TODO reminders/nudges are separate from Freehand's `progressUpdates` and `contextReminders` (see Progress and context reminders). **TTSR** (`ttsr=native|off`), **intent tracing** (`intentTracing=native|off`), **bash output** (`bashOutput=native|raw`: disables the shell minimizer and line cap), and **auto-prune** (`autoPrune=native|off`: disables OMP stale-read supersede and useless-result pruning) follow the same pattern. The `freehand` and `hybrid` presets set TTSR/intent tracing off, bash output raw, OMP TODO reminders off, the FreeHand meter style and immediate edit timing, but keep auto-prune **native**: OMP's cache-aware pruning saves cost; `off` is FreeHand-pure, where only the model prunes.

## Approved adaptation and ownership

Freehand is an extension over OMP's native session, not a second harness. Session-only actions are grouped under **4 Advanced → This session** and the same list is available from `/freehand menu`; none of them is written to saved settings.

- **Meter details.** `meterDetails` is an on-demand, read-only report. It keeps OMP's context estimate separate from the newest recorded request, own-branch usage, the native session ledger, linked child journals and one measured overlay. Unknown fields are null, never zero; the sections are never added together. It does not change meter lines, pulse cadence or prompt text and collects nothing in the background.
- **Native transcript editor.** `buildTranscript`, `adoptTranscript` and `prepareTranscriptEdit` maintain the file described under [Transcript file](#freehand-mode-descriptive-prompt-transcript-file-meter): stable ids and groups, notes and image counts. Complete, shorter valid edits are adopted before the next request and at turn end, journaled with an exact inverse; invalid documents are rejected whole. A provider request-shape rejection reverts the adopted edit, while rate limits, 5xx/network errors and aborts change nothing.
- **Range summary.** `prepareTranscriptRange` replaces an inclusive run of whole groups with one note. It requires stable contiguous groups and their exact one-call/one-result pairs, and rejects a note, host message or active user turn inside the range, images, signed/private or non-text content, positional groups, and a summary that is not shorter than the range. The note keeps the range's ordinal place and the change carries an exact inverse.
- **Durable same-branch transaction.** `stageTranscriptTransaction` creates one versioned `local.omp-freehand.transcript-transaction.v1` entry with the forward journal and its exact inverse; `settleTranscriptTransaction` records acceptance. `transcriptRecovery` scans the active branch newest first and stops at `/clear` or compaction. `rollbackTranscriptTransaction` rolls back only an unaltered, same-owner pending or accepted transaction, once per process. A foreign-owner, superseded, inverse-less or otherwise uncertain transaction is **review-only**; rollback appends the inverse and never rewrites history.
- **Completion check.** Off by default and session-only; it needs the native session id. Enable, change or clear it from **4 Advanced → This session** or `/freehand menu`. The user supplies a JSON argv array such as `["npm","test"]`; it runs directly, without a shell, under a fixed 20 s bound. Only a successful stop of the main agent runs it. A validator failure (non-zero exit) returns one generic native continuation for that request; the following stop is rechecked exactly once, with no second continuation, retry loop or `decision:"block"`. Validator output stays local and sanitized. Provider errors, aborts and subagents skip the gate.
- **Images.** Staging is user-selected and native: choose or paste an image in OMP's composer. Freehand never captures, downloads, generates, copies or re-encodes image payloads; the transcript reports only an image count, and any entry containing an image is refused for a range summary.
- **External A/B runner.** `npm run bench:omp -- …` runs `scripts/benchmark-omp.mjs` outside the plugin. It prints a plan and spawns nothing by default. Only a matrix `--execute` with an explicit `--model` calls a model; `--probe --execute` writes a loopback `models.yml` and reads OMP RPC's `get_available_commands` with no account, credential or model call. Matrix runs use fresh `omp-bench` profiles, isolated HOME/TEMP/workspace copies, checked budgets and per-run parity. Unknown usage is null, never zero, and small runs are indicative only. The two user files `~/.omp/agent/config.yml` and `~/.omp/plugins/omp-plugins.lock.json` are hashed before and after and never written.
- **Standalone check.** `node --experimental-strip-types scripts/check-omp-result.mjs -- <command> [args...]` (also available as `npm run check:result -- -- <command> [args...]`) uses the same runner and classification without an OMP session. The script prints one JSON receipt; exit 0 is passed, 1 failed, 124 timeout, 126 unsupported/not executable, 127 not found and 2 usage. The command never sees a shell.
- **Ownership boundary.** OMP owns the model call and ACP/web/MCP/provider transport, permissions/approvals, retry/fallback, compaction and tasks/subagents, including their spawning, budgets, retries and accounting; Freehand reads linked journals only and marks child usage unknown or partial when coverage is incomplete. OMP also owns the native composer, dialogs, TUI and status rendering. Freehand does not implement a subagent budget, worker, model router, custom renderer or replacement UI engine: those would duplicate OMP's execution, approval and accounting semantics outside its native surfaces.

## Performance and scope

- Exact one-entry prompt projection cache (bounded input/skill snapshots; compares values, never just object identity). Mutated base/skill text invalidates the hit. Cache miss cost and hit rate are workload-dependent. No provider prompt-cache claims.
- One pass through active messages; combined branch ambiguity/edit scan; skip assistant transformation pass when no candidates. No cached mutable session journal, no polling.
- Read-only help, prompt, skills, breakdown, pulse, models and effort avoid branch reads. Meter details and heavy tree accounting remain on demand. Native status update is deduplicated; UI-only telemetry does no work in headless mode.
- Session-only native overrides (compaction threshold/idle/cache warming, TTSR, intent tracing, bash output limits, auto-prune, prompt skill listing, descriptive `systemPromptTemplates`, todo reminders/nudges) are restored on plugin off, mode change or session shutdown; no persisted OMP setting is written. Provider permissions, native memory backend, user/project rules, task scaffold and billing are unchanged. Recursive usage coverage remains incomplete where OMP/provider journals lack data. Native Shake remains upstream-blocked.

Run `npm test` (local mocks and pure-function checks); `npm run bench:local` (synthetic local CPU only); `npm run bench:omp -- …` (external A/B plan by default; only an explicit `--execute` calls a model); and `npm run check:result -- -- <command> [args...]` (standalone completion check). See `docs/LIVE_TEST.md` for disposable-profile, loopback-provider, RPC, PTY and user-hash checks. These commands do not by themselves prove live OMP, provider, Windows TUI or RPC behavior, and no test count or real-model benchmark result is claimed here. Upstream contract drafts are `docs/UPSTREAM.md` (not submitted).

## Standalone and rollback

`dist/omp-freehand-v40.ts` is deterministically generated from the same modules, with native plugin settings disabled by default because it is not installed as a plugin. `/freehand` control center, cache, status and legacy profiles still work. Build with `node scripts/build-standalone.mjs`; the bundle orders `transcript-journal` before `context` and `completion-check` before `core`. If native plugin installation fails, use standalone **instead**, after disabling the plugin and removing other Freehand copies. Do not copy the complete source directory into native extension auto-discovery.

To roll back, close OMP and use `omp plugin disable omp-freehand`; verify the native plugin is disabled, restore the original backed-up standalone file to its original path, restart. The `Rollback-Freehand.ps1` script performs this sequence with an explicit backup path and refuses to overwrite an existing target. If native disable is unsupported/fails, resolve it in the native plugin manager first. Legacy profile/history compatibility is preserved; any native plugin settings remain managed by OMP. No automatic update, uninstall or upstream mutation has been performed.
