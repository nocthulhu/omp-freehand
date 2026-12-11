# Live acceptance checklist (OMP installed machine)

The included automated tests are local mocks/pure-function tests, not OMP integration tests. Perform these with a new disposable `omp --profile <throwaway-name>` session, no sensitive repository output, and the native template intentionally disabled if you want to verify prompt-mode switching. The checks below report behavior; this file claims no test count, pass result or real-model benchmark.

## Native installation and settings
1. Close all OMP instances. Back up the legacy standalone outside extension discovery. Extract to a stable folder and run `omp plugin link <absolute-package-folder>`. `omp plugin list` should show one Freehand plugin.
2. With a disposable OMP config root, use `omp plugin config list omp-freehand --json` to inspect the schema. Open `/freehand settings` and choose **Defaults and advanced settings → Edit saved features**, **Try a preset for this session**, or **Explain the current session**. Decline the first trial; confirm a second one, verify `/freehand explain`, then run `/freehand preset auto`. Saved values must be unchanged. Open **Edit saved features**, pick the **Presets & routing** section, select `balanced`, submit, then confirm. Verify saved values and reload. Open Edit again, pick the **Telemetry & display** section, and cancel; the saved values must not change.
   With no session running, use `node <package>/scripts/freehand.mjs status`, `preset native`, and `disable`. Start fresh OMP and verify Freehand does not load. Close it, run `enable`, then start again and verify the saved preset and `/freehand explain` are available. Repeat with a named profile; the default OMP scope must stay untouched.
3. `/freehand doctor` must report `nativeSettings.status: native`, plus `transport: native-api` or `native-cli` and the intended preference values. If unavailable, use legacy settings/session commands; do not assume the settings are effective.
4. Inspect `/freehand status`, `/freehand settings status` and `/freehand discovery`. Confirm the legacy exact-model binding is intact. If your saved legacy profile is `off` or restricted, native preset does not silently widen it.
5. `/freehand` opens the menu. Test cancel, status, session configure, a preset and statusbar toggle. Verify UI mode does not inject model-facing telemetry. If OMP is in headless print mode, `/freehand` should fall back to status; no dialog/widget is attempted.

## Capability checks
Run the following user prompt after `/freehand preset balanced` and a harmless normal request (all model calls consume provider resources):

> Validate Freehand 0.40.1 only in this disposable session. Use help and pulse. Search existing text history, list groups in turn and batch modes, and inspect one harmless eligible read result. Shorten it, verify original recall, then restore it. Export two exact result IDs, verify the export format, and discard without editing any other file. Inspect meter and native context prerequisites. Check the current effort authorization without changing it unless I explicitly grant it. Report actual results, unknown values, and unsupported host APIs. Do not modify project files or global settings, spawn agents solely to test accounting, or perform routine context maintenance. Never assume missing usage is zero.

Then open `/freehand explore` and view an original preview. For UI restoration, explicitly select a saved overlay in a disposable session and confirm. `/freehand perf` should expose local counters; prompt cache hits require exact repeated base prompt and skill registry. A zero hit count is valid.

## Model and session transitions
- In `/freehand configs`, verify that the model picker uses OMP model IDs and the agent picker includes `main`, `task`, and `scout`. Load a preset into one model, edit a feature, save as a named preset, and apply it to the scout config. Deleting the named preset must leave both configs intact. Switch to a different model with the same base and verify its own features apply. When the scout has no Bash, its other settings must still apply.
- Open `/freehand presets` and load `freehand` into **My config**. Verify it retains native `task` without ordinary file editing tools. Edit **Compaction → Native** in `/freehand my-config`; `/freehand compaction` must list no `compaction.*` or `providers.cacheWarmingStrategy` entry in `nativeOverrides.applied`. Save My config as `fh-omp`, edit My config again, and verify `fh-omp` is unchanged. Load `fh-omp`, then confirm deleting that unreferenced preset leaves My config intact. A declined review must save nothing.
- Route `main=my-config` and a matching model to a named snapshot. Verify the model rule wins; clear it and verify the agent follows My config. A saved snapshot must not follow changes to My config.
- Set `customPresets=lean=freehand+compaction:native`, `agents=main=lean,task=hybrid,scout=stock`, and `models=@smol=stock,*opus-5.5*=freehand` in a disposable scope. Check that status reports the expected source and selector; an unmatched rule gets an advisory warning if the host can list that inventory. Inspect a subagent on another model; no rule should bring an unlisted agent into Freehand.
- In one session, prompt on a model routed to Freehand, switch to one routed to stock, then switch back. Check the actual active tools, effective prompt and native overrides in each request; verify Freehand's state is cleared in stock. Verify `/freehand settings` still opens and `/freehand settings legacy` is separate.
- Test a known exact-model saved effort grant, then select another model; it must be unavailable there. Native settings and presets must never grant effort/dynamic/assistant permissions.
- Verify `/freehand telemetry auto`, `/freehand telemetry interval 8`, and `/freehand telemetry manual`; model-facing pulse is passive, cadence-bound, and not proof of provider receipt.
- Test branch, session switch, reload, compaction, shutdown; observe that saved edits stay reversible and transient export/UI state is cleaned up. If an old host does not expose the same lifecycle events, report it rather than assume support.
- Test discovery only in a separate launch. Native load mode status is not proof of the provider wire schema.
- Compare V36 vs 0.40.1 on identical repeated tasks, same model, effort, permissions, native template, telemetry mode and config. For V3.1 workload, use the same fixture/evaluator, isolated workspaces, rotated order and at least three repeats if feasible. Do not compare UI-only telemetry against auto telemetry as if only the version changed. Recursive costs may be incomplete; no wire-cache/benchmark superiority claim is made.

## External A/B and completion checks

Run these from the package folder on Node 22.16+, with a disposable `--profile` and a run root outside this repository and `~/.omp`. They are separate from the plugin.

1. **Loopback provider and RPC probe (no model call).**
   `node scripts/benchmark-omp.mjs --probe --freehand-preset <preset> --freehand-repo <absolute-package-folder> --execute --out probe.json`
   The probe writes a native `models.yml` for `smoke/offline-check` at `http://127.0.0.1:1/v1` with the literal `apiKey: unused`, starts OMP RPC and requests `get_available_commands`. The Freehand variant must expose the extension command `freehand`; stock must not. Any credential forwarding, provider account use or assistant/model call fails the probe.
   `<preset>` must be an active built-in preset; `stock`, `off` and `inherit` do not activate Freehand.
2. **Matrix plan and user hash check.**
   Omit `--execute` first: `node scripts/benchmark-omp.mjs --model <provider/id> --effort <level> --max-time 10m --max-cost <usd> --repeats 1 --freehand-preset <preset>`. Review the runs, isolated workspaces and fresh `omp-bench` profiles. Only add `--execute` when you intend model calls. Then check `guards.isolation`, `parity` and `guards.userConfig.unchanged`: the runner's `hashUserConfig` guard hashes `~/.omp/agent/config.yml` and `~/.omp/plugins/omp-plugins.lock.json` before and after and never writes them. Forward a provider key only with `--pass-env NAME`; only the name is recorded. Treat small runs as plumbing checks, not a benchmark result.
3. **Standalone completion check.**
   `node --experimental-strip-types scripts/check-omp-result.mjs -- node -e "process.exit(0)"` prints one JSON receipt and exits 0. A failing validator exits 1; timeout 124, unsupported/not executable 126, not found 127, usage 2. The command after `--` runs directly, with no shell, under a fixed 20 s bound. This does not prove the in-session stop gate.
4. **Session actions.** In the disposable interactive session, open **4 Advanced → This session** and `/freehand menu`. Run the on-demand meter-details report and confirm it separates the host estimate from recorded sections without adding them. Enable a completion check with a harmless JSON argv validator such as `["node","-e","process.exit(1)"]`; expect one re-verification pass, one recheck, no second continuation and no model-visible validator output, then clear it. Review a saved transcript transaction: only a same-owner pending/accepted one may roll back; a foreign or superseded one is review-only; `/clear` or compaction removes the offer. None of these actions may change saved settings.

## Terminal settings editor (manual PTY check)

Run this in a real terminal, once narrow and once wide, with a disposable profile and a selectable model. Before the editor steps, open **4 Advanced → This session** and `/freehand menu`; the session actions must be present and must not change saved settings. Keep the same session open through all steps.

1. Start `omp --profile <throwaway-name> --no-session`, wait for the `FH:` status indicator, and type `/freehand settings`. Choose **Edit current model — …**. The FREEHAND SETTINGS screen opens on **Tools & prompt**.
2. Press **P**, pick a built-in preset such as **Balanced**, and press Enter. The preset is loaded into the draft and the status line shows unsaved changes. Nothing is saved.
3. Change several fields across groups:
   - **Tools & prompt**: Prompt style → **Freehand**. Tool access → **Bash**, then **Del** to return it to its default.
   - **Tab** to **Context editing**: Edit timing → **Cache-aware**.
   - **Tab** to **Compaction**: Compaction → **Last resort**. Last-resort reserve: Enter, type `90`, Enter.
   - **Shift+Tab**, then **Tab**: the Context editing and Compaction edits must still be there.
   - **Tab** to **Telemetry & display**: Telemetry → **UI only**. Pulse interval: Enter, type `12`, Enter. Meter style: → then ← to return it to its default.
4. Press **S**. One review titled **Save config for model …** appears, and nothing is written before you confirm. Choose **Yes**; the editor closes.
5. Reopen the same target. The status line must show no unsaved changes, and every value from step 3 must be present, with Pulse interval at 12. `/freehand explain` should attribute the session's preset to this model configuration.
6. Discard test: reopen, change Pulse interval to 20 (the status shows unsaved changes), then press **Esc**. The editor closes with no review. Reopen: Pulse interval must still be 12.
7. Render check, narrow then wide:
   - Narrow (about 80 columns): the help for the highlighted row sits below the list. The group line, status and key lines wrap or end in `…` without overlapping. Move the highlight with ↑ and ↓; the help follows it.
   - Wide (about 120 columns): the help sits beside the list, the active group is in brackets with its neighbours visible, and the key line still shows S, C, X and Esc.
8. Copy: reopen the target and press **C**. At the name prompt, clear the suggested name, type `fh-copy`, and press Enter. Choose **Yes** on the review **Save preset fh-copy**. The target's values must be unchanged, and the preset library lists `fh-copy`.
9. Inherit: reopen the target and press **X** (the status now shows inherited defaults), then **S**. Choose **Yes** on the review **Remove this exact configuration and return to inherited routing.** Reopen: the target inherits again, and `fh-copy` is still in the preset library.

Pulse interval accepts 1–128, and Last-resort reserve accepts 50–99.

Pass: every step shows the expected screen; nothing is saved before a confirmed review; Esc, a declined review and Copy leave the target's saved values unchanged; Inherit removes only that target's config.

For the dialog path (RPC with interactive dialogs), run the same target checks through **Apply a preset**, **Edit features**, **Save as a preset** and **Remove this config (inherit)**. Headless sessions have no editor and no menus.

## Report
Send exact `omp --version`, doctor/settings/status/perf outputs, the loopback probe report, the matrix `guards.userConfig`/`guards.isolation` lines, and `check:result` receipts (redact personal paths), observed UI behavior, and the first error if any. Do not summarize these as a pass or a benchmark result. Never share credentials, raw unrelated journals, or private repository text.
