# Changelog

## 1.0.6

- **Release update check & `/freehand update`:** Checks GitHub Releases (with ETag `If-None-Match` support, rate-limit redirect fallback, 24h local cache, and SemVer comparison) once per interactive main session and displays the exact install-source-aware OMP upgrade command (`omp plugin upgrade omp-freehand@<catalog>`, `omp plugin install github:...`, `omp plugin upgrade omp-freehand`, or `git -C <path> pull`). Adds on-demand `/freehand update`, the `updateCheck` setting (default `true`), and `OMP_FREEHAND_NO_UPDATE_CHECK=1`.
- **Removed MCP deferral & skill catalog/compact mechanisms:** Removed `mcpMode`, `skillMode`, `src/mcp-lazy.ts`, `src/skills.ts`, `action="mcp"`, `action="skills"`, `/freehand mcp`, `/freehand skills`, and OMP `skillful` overrides from settings, presets, runtime, and docs so Freehand never hides, folds, or restricts user-installed plugins, MCP servers, or skills (OMP natively manages project-scoped MCPs and skills). Restricted tool profiles (`hybrid`/`bash`) continue to preserve all MCP, extension, and SDK tools.
- **Fixed stuck `coldCachePending` under meter & adaptive telemetry:** Cleared `s.coldCachePending` after subsequent same-model requests in `stampLastRequest`, after `s.meter` evaluation, and on non-alerting `adaptiveTelemetry` turns so warm caches are no longer misreported as `cold-cache` (`rebuildOnce: 0`) for the rest of a session after a model switch.
- **Unambiguous short ID prefixes & leaner `inspect`:** Added `shortIdOf` and `resolveToolCallId` so `drop`, `shorten`, `recall`, `restore`, and `transcript_export` accept unambiguous short prefixes (`>= 6` chars) of long OpenAI Responses API IDs (`call_...|fc_...`) while rejecting ambiguous prefixes. Made `action="inspect"` emit compact JSON, optional `pageSize` (1–50, strict-schema `0` falls back to default), `level="compact"` (default 15 rows), per-row `shortId` for long IDs, and omit redundant default fields and verbose `economics.scope` prose.
- **CLI-aware `freehand_context` description & help:** Updated the registered tool description (`freehand_context --help`), `action="help"`, and command-mode guidance with CLI-compatible usage, `shortId` prefix support, and explicit `inspect` compact JSON `.results[]` (`jq`) guidance.
- **Subagent configs now do context hygiene:** Context reminders are no longer limited to the main session; any agent whose preset enables them gets them, using the same cost-gated economics. The `worker` preset now uses `contextReminders=adaptive` (repeat every 16 tool rounds), so delegated agents routed to it trim stale output when cleanup pays instead of growing until OMP compaction. Progress updates remain main-session-only.

## 1.0.5

- **MCP server discovery, `mcp.evalNamespaces` harmony & `mcpMode=strict`:** Fixed `mcpMode=lazy` server grouping to read OMP's top-level `mcpServerName` and `mcp__<server>_<tool>` naming instead of collapsing all servers under `"mcp"`. `mcpMode=lazy` now yields automatically when OMP's `mcp.evalNamespaces` is active with `eval` enabled (avoiding duplicate gating that hid `eval` MCP globals), while new opt-in `mcpMode=strict` enforces per-session MCP server gating even when `mcp.evalNamespaces` is on.
- **Strict-schema tool calls & batch `drop`:** Normalized empty selector defaults (`""`, `[]`, `0`) across `freehand_context` actions so strict-schema models no longer hit `id` vs `ids` or `query`/`offset` collisions. Batch `drop` now replaces previously `shorten`ed tool results with a drop marker instead of skipping them as already edited.
- **Lean `inspect` & sharper `skills` search:** `freehand_context(action="inspect")` now returns a compact cleanup-focused payload with single-line per-result previews so candidate lists stay intact without middle-truncation (full prompt and usage diagnostics remain in `action="meter"`). `action="skills"` now applies informative-token filtering on multi-word shared-prefix queries, defaults to 8 trimmed results, and includes `families` only in browse mode.
- **Cache-aware economics, `editTiming=cold-only` & `mediaEdits`:** Bounded `requestsSoFar` to the current compaction segment with a 10–100 request horizon cap, extended warm-cache detection for OMP keepalive / long-retention / idle-warming windows, and respected OMP's `provider.appendOnlyContext` provider list (keeping Anthropic/Claude on normal break-even cleanups). Added opt-in `editTiming=cold-only` (hold edits until cache cools, model switches, or pressure threshold is crossed) and `mediaEdits=drop|off` (`drop` default allows inspecting and reversibly dropping snapcompacted image tool results; opt-in `off` locks edits to text-only results while still reporting `nonTextBlocks` and `mediaBytes` in `inspect`).
- **Preset & OMP harmony:** `freehand-omp` now uses `promptMode=freehand` (preserving OMP's native feature docs and tool routing), `guided` now defaults to `editTiming=cache-aware` alongside its cost-gated telemetry and reminders, and reminders/prompts adapt call syntax when `freehand_context` is exposed as a mounted command vs a top-level tool.

## 1.0.4

- New `skillMode=native` (default fallback for `inherit`, `guided`, `native`, `off`) leaves OMP's `skillful` setting untouched, and new `skillMode=compact` (`/freehand skills compact`) keeps project-local and ungrouped skills visible by bare name while folding foreign-project OMP managed skills (via `x-omp-provenance.projects`) and large prefix families into one searchable summary line. `compact`, `catalog`, and `full` override OMP's `skillful=false` so skills never vanish; when `freehand_context(action="skills")` is active, `full` compacts automatically so full descriptions are never duplicated alongside search, and `off` omits the prompt listing while keeping `action=skills` searchable.
- Upgraded `freehand_context(action="skills")` local search across skill modes: IDF-weighted token and light-stem ranking with multi-term coverage, project tie-breaking, and family summaries.
- New opt-in `mcpMode=lazy` (`/freehand mcp lazy`): holds top-level MCP server tools off the active tool list, advertises deferred servers in one line, and lets the model search and enable servers on demand via `freehand_context(action="mcp")`. Fails open when `freehand_context` is hidden (`contextAccess=file`).
- Preset distribution: `freehand-core`, `freehand-omp`, `raw`, `autonomous`, `headless` and `worker` now default to `skillMode=compact` and `mcpMode=lazy`; `lite` adds `mcpMode=lazy` with `skillMode=off` (zero prompt skill lines, still searchable via `action=skills`); `balanced` uses `skillMode=compact` with `mcpMode=native`; `guided`, `native` and `off` use `skillMode=native` with `mcpMode=native`; `freehand` and `unchained` keep their file-only skill/MCP exposure.
- Skills and MCP servers stay within what OMP enables: only skills OMP loaded and MCP tools OMP selected are listed, searched or enabled. `/freehand tools custom` picks are no longer held back by `mcpMode=lazy`, and an MCP tool OMP later deselects leaves the baseline.

## 1.0.3

- A role config now applies to its own agent whatever model that agent runs. The `default` config reaches the main session after you switch its model and its `/tan` clones. A sub-agent keeps the role OMP spawned it with (else its name, else the `@role` its definition asks for, such as scout's `@smol`) when it falls back to or is spawned on another model. Previously these sessions fell back to stock OMP.
- An exact model config still takes precedence, now also mid-run: a retry fallback to a model with its own config switches to that config for the remaining requests instead of waiting for the next prompt.

## 1.0.2

- **Ctrl+S** opens the Config editor’s review directly, including from a value picker. Enter confirms; Escape returns to the draft.
- `/freehand tools custom` opens a session-only toggle menu for OMP tools, including MCP and extension tools. Apply or cancel the staged selection; the command still accepts an exact comma-separated list in headless mode.
- Changing tool profiles now keeps MCP, extension and SDK tools that OMP enabled after startup, without re-enabling tools OMP deselected.
- File-only skill catalogs retain descriptions. Descriptive prompts return the actual report from both `/freehand prompt` and `freehand_context`.
- Routing screens distinguish an unsaved draft from the effective fallback. A settings write is no longer called saved if the read-back is unavailable.
- `/new` applies saved routing to the new session instead of losing Freehand. Reapplying the compaction policy keeps the overrides that enforce Freehand's reserve.
- Pending cache-aware context edits can take effect on the first request after the cache goes cold or the model changes.
- The transcript editor stops listing results removed by compaction without waiting for another model request.

## 1.0.1

- Nothing assigned now means stock OMP. The global `preset` setting is gone; a target gets a preset only from a session preset, an exact model or role config, a Models rule or an Agents rule, and an old saved `preset` value is ignored silently and never blocks saving. A saved feature field fills in what a chosen preset leaves open, but never selects one on its own.
- Hybrid and Bash tool profiles no longer hide MCP servers' and other plugins' tools; they trim only OMP's built-in tools.
- Saving settings now reports any value OMP did not keep (read back differently right after writing) instead of claiming it was saved.

## 1.0.0

- `freehand`, `freehand-core` and `freehand-omp` now explain how to act on context cleanup alerts. Set `cues=off` to opt out. `unchained` still omits this guidance.
- Adaptive context reminders repeat after `contextReminderRepeat` completed tool rounds while cleanup still pays (12 on the Freehand rungs and Guided, 16 on Balanced and Headless, 24 on Raw, 32 on Native; 0 disables repeats). They also fire again when context pressure enters a higher ten-point band, and a cleanup-recommending pulse restarts the count.
- Local platform checks: `npm run test:linux` runs the full suite and a Marketplace install in an offline Linux container; `npm run test:macos` runs the same on a Mac.
- Scenario presets: `headless` for non-interactive runs (CI, scripts), `lite` for small or cheap models, and `worker` for subagents.
- Cost-gated context reminders and cache-aware edit timing now share one model: cleanup or an edit goes ahead only when it repays its prompt-cache rebuild within the expected remaining requests, when the cache is cold, or under pressure. Adaptive reminders state the measured cost when catalog prices are known. `freehand-omp` now defaults to cache-aware edit timing.
- `freehand_context` drop accepts 1–100 exact IDs in a single reversible entry and reports skipped IDs by reason; it fails only when none can be dropped. Restore and reset accept up to 100 IDs as well.
- Settings are stored in OMP. The plugin no longer reads standalone profiles or translates retired preset names.
- Cross-platform cleanup: the Windows PowerShell install and rollback scripts are gone. Install is `omp plugin link <absolute folder>` on any OS; recovery is `scripts/freehand.mjs`, `omp plugin disable omp-freehand`, or a one-off `omp --no-extensions` launch.
- Progress updates and context reminders: progress reminders during long silent stretches in the main interactive session, and adaptive or periodic context reminders in the active main session. Both are passive (attached to the next existing request, never a new model call) and separate from telemetry cues and OMP's own TODO reminders.
- A completed response now refreshes the cache-warm window, so long multi-request runs are not treated as cold-cache minutes after the prompt started.
- Context hygiene is the model's job: after a context reminder or an alerted pulse, the model is asked to clean stale output in one batch. The pulse no longer says no action is needed when no cleanup is due.

## Earlier releases

- Exact per-model and per-role configurations with explicit precedence (model beats role, they never merge, exact configs beat routing rules), and a four-tab settings workspace (Targets, Presets, Config, Advanced) with review-before-save, save-as-preset and inherit reset. An unassigned session with no applicable config or rule runs stock OMP untouched.
- Presets selectable by session, agent, model pattern or role assignment, plus named custom presets built from a built-in base and setting overrides. Status and explain views report which preset won and where it came from.
- A descriptive-prompt mode modelled on microsoft/FreeHand: short runtime prompt, shell-first tool access, an editable transcript file and a neutral context meter. Transcript edits are journaled, reversible overlays; invalid edits are rejected whole, and a provider request-shape rejection reverts the preceding edit.
- On-demand meter details, transcript range summaries and a durable transcript transaction with review and rollback of same-owner transactions. All are session actions and write nothing to saved settings.
- An optional session-only completion check: a user-supplied command run directly without a shell, with one continuation and one recheck on failure. The same check is available as the standalone `check:result` script.
- Prompt and skill-list rewriting is cached within a session when inputs are unchanged; branch reads are lazy, and status updates are deduplicated.
- Native plugin settings with CLI fallback at startup and reload, live acceptance notes in `docs/LIVE_TEST.md`, and external comparison tooling (`bench:omp`, `bench:local`) that runs outside the plugin and writes nothing to your user configuration.
