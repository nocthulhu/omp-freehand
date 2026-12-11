# Unreleased

- Added optional progress updates for long silent stretches: after 5 consecutive silent assistant responses or 60 seconds with at least one silent response (both configurable, 1–128 turns / 1–600 seconds), up to 3 consecutive reminders per user request, each re-arming the counts. Visible assistant text resets them; tool output and thinking alone do not. Main interactive sessions only — never headless or subagents.
- Added optional context reminders: adaptive (cost-gated, see below) or periodic (every 16 completed assistant tool rounds by default, 1–128; rounds, not individual tools). Periodic is opt-in only. Active main sessions only — none in stock/off sessions, while context editing is paused, or duplicating a cleanup hint already in the same batch.
- Added four scenario presets: `economy` (Cost Saver: `freehand-omp` with cache-aware edit timing for long, expensive sessions), `headless` (unattended print/RPC/CI runs), `lite` (small, local or low-context models: core file tools, minimal prompt, no skill list or memory tools) and `worker` (subagents, e.g. `agents=main=freehand,task=worker`). The spectrum is now `unchained`, `freehand`, `freehand-core`, `hybrid`, `freehand-omp`, `economy`, `raw`, `autonomous`, `headless`, `lite`, `worker`, `balanced`, `guided`, `native`, `stock`.
- Preset reminder defaults: progress on for `freehand`, `freehand-core`, `hybrid`, `freehand-omp`, `economy`, `balanced`, `guided`; context adaptive for those plus `headless`, except that `unchained`, `raw`, `autonomous`, `lite`, `worker`, `native`, `stock` and `off` stay silent; `periodic` opt-in only. Reminder fields follow the normal setting precedence; custom presets and exact Model/Role configs inherit base-preset defaults unless they set these fields themselves.
- Reminders are passive — attached to the next existing request, never a new model call, never an early stop — and separate from OMP's own TODO reminders and from telemetry cues/pulses; changing one does not change the others.
- Clarified preset guidance: previews distinguish automatic defaults from on-demand Meter details, transcript editor/range/rollback, images and the explicitly authorized completion check; `hybrid` adds memory tools only when OMP offers them (otherwise it is `freehand-core`); presets are capability tradeoffs, not proven model rankings; Guided telemetry is adaptive when inherited.
- Context cleanup follows cache economics. Adaptive context reminders and the stale-output pulse fire only when at least 8k tokens (or 2% of the context window) of stale tool output can be removed and the cleanup pays for its cache rebuild within the expected remaining requests (at least 10, about as many as the session has made), or when pressure or a cold cache makes it worthwhile. Reminders state the measured cost when catalog prices are known.
- Cache-aware edit timing uses the same model: the rebuild is priced with cache-write and cache-read prices (no write premium when unpriced), replacing the fixed ten-call limit.
- `freehand_context` drop accepts 1–100 exact IDs and applies every applicable one in a single reversible entry, reporting skipped IDs by reason; it fails only when none can be dropped. Restore and reset also accept up to 100 IDs.
- Context hygiene is the model's job: the policy and tool description ask it to clean stale output in one batch when a reminder or alerted pulse appears. The pulse no longer says "no action needed" when no cleanup is due.
- A completed response now refreshes the cache-warm window, so long multi-request runs are not treated as cold five minutes after the prompt started.

# 0.40.1

- Added exact, by-value configurations for OMP Models and Roles. **Model > Role > Inherit** precedence is explicit: Model configs win, exact Role configs follow, and neither merges with the other or routing rules.
- Option A preserves stock OMP for an unassigned session when no exact target config, routing rule, explicit global preset, or explicit global feature override applies.
- The fullscreen, fixed-viewport TUI workspace follows keyboard focus and uses tabs **1 Targets**, **2 Presets**, **3 Config**, and **4 Advanced**. The `Selected:` target banner and active-session summary remain visible on every tab. Bare `/freehand` opens the workspace when the custom TUI screen is available; `/freehand settings` is an alias, and `/freehand menu` explicitly opens the control center.
- `Enter` on a target selects it and opens **2 Presets**, whose first choice is **Edit current config**. `Enter` on a preset opens its draft on **3 Config** for the selected target.
- **2 Presets** is a pure combination library: eleven permanent built-ins with a practical description, technical details, and any effective feature values, plus saved custom combinations. There is no separate preset editor.
- **4 Advanced** combines This session controls, scrollable explanation, reviewed session-only presets, conditional live-override resets, diagnostics, raw settings/routing, reload, and confirmed reset of all Model and Role configs.
- The embedded target editor supports section navigation, review-before-save (`S` → `Enter`), `C` Save as preset, inheritance reset (`X`), and dirty guards when switching tabs or exiting. RPC retains its native-dialog fallback when no custom screen is available; headless mode retains text status.
- Workspace writes use conflict checks, invalid-document guards, active-session pin checks, and stale live-override checks; ordered preset renames report partial recovery when a write fails.
- Added FreeHand and Hybrid presets: runtime description, editable transcript, neutral meter and near-limit compaction. Stock OMP leaves the prompt, tools and settings native.
- Select presets by agent, model ID, OMP model assignment or session. Define custom variants without changing global defaults. Status explains what selected the preset; settings flag rules that match no known agent or model.
- Every setting and preset explains what it changes before you save it. Model and Role configs are separate and never create agent/model combination entries.
- Keep OMP's notes-backed compaction available independently of delegation. Preserve the notebook through transcript overlays and reject omissions that only identify a message by position.
- Settings reviews flag inactive mode parameters and overlapping routing rules. Memory tool visibility, project-context inclusion, cue text and resource-line formatting can be configured separately from their profiles or output modes.
- Transcript projection is incremental. Optional cache-aware edits defer expensive cache rebuilds; request-validation failures roll back the preceding transcript edit.
- Added an on-demand meter-details report that separates the host estimate, the newest recorded request, own-branch usage, the native ledger, linked children and one overlay; unknown stays null and no background collection was added.
- Added native transcript range summaries for inclusive whole-group runs, with exact inverses and rejection of active-turn, image, signed/private, non-text and incomplete tool-pair content.
- Added a durable same-branch transcript transaction envelope with settle markers and review/rollback of same-owner pending or accepted transactions; foreign, superseded or inverse-less transactions are review-only.
- Added a session-only completion check, off by default: user-supplied JSON argv, no shell, fixed bound, one native continuation per request and one recheck; validator output stays local. Added the standalone `check:result` CLI.
- Documented image staging as user-selected through OMP's native composer; the plugin reports counts only and never copies, downloads or generates image payloads.
- Added the external `bench:omp` A/B runner (plan by default; loopback RPC probe; disposable isolated profiles; before/after user-config hashes).
- Clarified ownership: OMP retains model calls, permissions, retry/fallback, compaction, tasks/subagents, ACP/web/MCP/provider surfaces and UI; Freehand does not own subagent budgets, a worker or a UI engine.
- Added `transcript-journal` and `completion-check` to the deterministic standalone build in dependency order.

# V40.0.0

V37: native OMP plugin manifest and typed preference reader; CLI fallback on safe/explicit native executable, legacy profile path resolution and preview-first migration. Native preference writes only through native CLI/UI, exact model authorizations stay separate.

V38: native UI control center, status, preset/configure menus, optional UI-only pulse, read-only context explorer and confirmed restore. Headless fallback. No global hotkey, custom footer/header, or unverified transcript presenter.

V39: exact bounded single-entry prompt/skill projection cache; combined branch scan, no second assistant pass without candidates, lazy branch reads and diagnostics, deduplicated UI status, configurable telemetry interval. Synthetic local microbench and counters included.

V40: modular source, deterministic standalone build, V36 source-parity and mock-runtime coverage, Windows backup/link/rollback scripts, native compatibility diagnostics and live acceptance checklist. Native plugin read/CLI/TUI/RPC, session event variants and provider exposure still need actual installed-host verification; no OMP runtime is bundled. No automatic upstream issues posted. Public native Shake and complete child usage remain outstanding.
