# Live test notes

The automated tests are local mocks and pure-function checks, not OMP integration tests. The steps below are for checking behavior against a real OMP install, in a disposable profile (`omp --profile <throwaway-name>`), with no sensitive repository output. They produce observations, not a pass/fail verdict or a benchmark result.

## Install and settings

1. Close all OMP instances. Make sure no standalone copy of Freehand is in an auto-discovery path, then link this folder: `omp plugin link <absolute folder>`. `omp plugin list` should show one Freehand plugin.
2. With the disposable profile, run `omp plugin config list omp-freehand --json` and check the schema. Open `/freehand settings`: pick a target in **1 Targets**, open **2 Presets**, load a preset into the draft, and cancel. Nothing saved should change. Repeat and confirm one save; check `/freehand explain` attributes the session to that config, then reset the target to inherit.
3. With no session running, from a project directory: `node <folder>/scripts/freehand.mjs status`, `preset native`, then `disable`. Start OMP and confirm Freehand does not load; close it, run `enable`, and confirm it loads again. Repeat with a named profile and confirm the default scope is untouched.
4. `/freehand doctor` should report native settings with `transport` of `native-api` or `native-cli` and the intended values. If native settings are unavailable, fall back to the legacy/session commands and do not assume saved values are effective.
5. In headless print mode, `/freehand` should fall back to text status; no dialog or widget is attempted.

## Capability spot checks

In a disposable session, apply `balanced` and make a harmless request, then:

- Run `/freehand explore`: list groups, inspect one eligible read result, shorten it, verify the original is recallable, restore it.
- Export two exact result IDs with `freehand_context`, check the format, and discard without applying.
- Check `/freehand perf` counters (a zero prompt-cache hit count is valid) and `/freehand discovery` (the reported mode does not prove what the provider received).
- Confirm `ui` telemetry injects nothing model-facing, and that a preset or routing change never grants effort: an exact-model effort grant stays unavailable on other models.

Session actions from **4 Advanced → This session** and `/freehand menu` (meter details, transcript review/rollback, completion check) must not change saved settings. If you enable a completion check with a harmless validator, expect exactly one continuation and one recheck on failure, no model-visible validator output, then clear it.

## Transitions

- Route by agent and by model pattern, with one exact model config on top; confirm the exact config wins, then remove it and confirm routing applies. Confirm an unlisted agent stays stock, and that no rule creates an effort, assistant or dynamic-tool grant.
- Switch models between a Freehand-routed and a stock-routed one in one session; check tools, prompt and overrides at the next prompt, and that Freehand state is cleared while stock.
- Try a session-only preset and `/freehand preset auto`; saved settings must be unchanged. Reload saved settings and confirm session-only overrides survive or reset exactly as the UI states.
- Exercise branch switch, session switch, compaction and shutdown; saved edits should stay reversible and transient export state should be cleaned up.

## Terminal editor check

Run once narrow (about 80 columns) and once wide (about 120), with a disposable profile:

1. Open `/freehand settings`, select a target, choose **Edit current config**. Change fields across sections (for example prompt style, edit timing, compaction reserve, telemetry interval), using `Tab`/`Shift+Tab` between sections.
2. Press `S`: one review appears and nothing is written before you confirm. Confirm, reopen, and check every value persisted; `/freehand explain` should attribute the preset to this config.
3. Reopen, change a value, press `Esc`: with unsaved edits the dirty guard offers review, save-as-preset or discard. Discard and confirm the saved value is unchanged.
4. Press `C` to save the draft as a named preset; confirm the target's saved values did not change and the preset appears in **2 Presets**. Press `X` and confirm to remove the exact config; the target inherits again and the named preset remains.

Check that help follows the highlighted row at both widths without overlap or clipping of the key line.

## External scripts

Run from the package folder (Node 22+), with a disposable profile and a run directory outside this repository:

1. Loopback probe, no model call:
   `node scripts/benchmark-omp.mjs --probe --freehand-preset <preset> --freehand-repo <absolute folder> --execute --out probe.json`
   The probe writes a loopback `models.yml`, starts OMP RPC and requests `get_available_commands`. The Freehand variant must expose the `freehand` command; stock must not. `<preset>` must be an active built-in; `stock`, `off` and `inherit` do not activate Freehand.
2. Matrix plan: omit `--execute` first and review the planned runs, isolated workspaces and budgets. Only add `--execute` when you intend model calls. Check `guards.isolation`, `parity` and `guards.userConfig.unchanged` in the output; the runner hashes your user config files before and after and never writes them. Treat small runs as plumbing checks, not results.
3. Standalone completion check: `node --experimental-strip-types scripts/check-omp-result.mjs -- node -e "process.exit(0)"` prints one JSON receipt and exits 0. Exit codes: 1 failed, 124 timeout, 126 unsupported, 127 not found, 2 usage.

## Reporting

Record what you observed: doctor/status/perf output, the loopback probe report, the matrix guard lines, `check:result` receipts, and the first error if any. Redact personal paths and never share credentials, raw journals or private repository text. Do not summarize the run as a pass or a benchmark result.
