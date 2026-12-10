# Live acceptance checklist (OMP installed machine)

The included automated tests are local mocks/pure-function tests, not OMP integration tests. Perform these with a new disposable session, no sensitive repository output, and the native template intentionally disabled if you want to verify prompt-mode switching.

## Native installation and settings
1. Close all OMP instances. Back up the legacy standalone outside extension discovery. Extract to a stable folder and run `omp plugin link <absolute-package-folder>`. `omp plugin list` should show one Freehand plugin.
2. With a disposable OMP config root, run `omp plugin config list omp-freehand --json` and verify the schema. In Tern, run `/freehand settings`. Verify that `preset` shows all six choices when expanded; if collapsed, click its `+2` button. Click `balanced` and `telemetry` → `ui`, submit the form, and confirm. Read both values back with the native CLI in the disposable root. Freehand should reload without an OMP restart.
3. `/freehand doctor` must report `nativeSettings.status: native`, plus `transport: native-api` or `native-cli` and the intended preference values. If unavailable, use legacy settings/session commands; do not assume the settings are effective.
4. Inspect `/freehand status`, `/freehand settings status` and `/freehand discovery`. Confirm the legacy exact-model binding is intact. If your saved legacy profile is `off` or restricted, native preset does not silently widen it.
5. `/freehand` opens the menu. Test cancel, status, session configure, a preset and statusbar toggle. Verify UI mode does not inject model-facing telemetry. If OMP is in print/RPC mode, `/freehand` should fall back to status; no dialog/widget is attempted.

## Capability checks
Run the following user prompt after `/freehand preset balanced` and a harmless normal request (all model calls consume provider resources):

> Validate Freehand V40 only in this disposable session. Use help and pulse. Search existing text history, list groups in turn and batch modes, and inspect one harmless eligible read result. Shorten it, verify original recall, then restore it. Export two exact result IDs, verify the export format, and discard without editing any other file. Inspect meter and native context prerequisites. Check the current effort authorization without changing it unless I explicitly grant it. Report actual results, unknown values, and unsupported host APIs. Do not modify project files or global settings, spawn agents solely to test accounting, or perform routine context maintenance. Never assume missing usage is zero.

Then open `/freehand explore` and view an original preview. For UI restoration, explicitly select a saved overlay in a disposable session and confirm. `/freehand perf` should expose local counters; prompt cache hits require exact repeated base prompt and skill registry. A zero hit count is valid.

## Model and session transitions
- Test a known exact-model saved effort grant, then select another model; it must be unavailable there. Native settings and presets must never grant effort/dynamic/assistant permissions.
- Verify `/freehand telemetry auto`, `/freehand telemetry interval 8`, and `/freehand telemetry manual`; model-facing pulse is passive, cadence-bound, and not proof of provider receipt.
- Test branch, session switch, reload, compaction, shutdown; observe that saved edits stay reversible and transient export/UI state is cleaned up. If an old host does not expose the same lifecycle events, report it rather than assume support.
- Test discovery only in a separate launch. Native load mode status is not proof of the provider wire schema.
- Compare V36 vs V40 on identical repeated tasks, same model, effort, permissions, native template, telemetry mode and config. For V3.1 workload, use the same fixture/evaluator, isolated workspaces, rotated order and at least three repeats if feasible. Do not compare UI-only telemetry against auto telemetry as if only the version changed. Recursive costs may be incomplete; no wire-cache/benchmark superiority claim is made.

## Report
Send exact `omp --version`, doctor/settings/status/perf outputs (redact personal paths), observed UI behavior, and the first error if any. Never share credentials, raw unrelated journals, or private repository text.
