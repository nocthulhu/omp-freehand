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

Open `/settings` → Plugins → Freehand on OMP versions which provide that settings screen, or use:

```powershell
omp plugin config list omp-freehand --json
omp plugin config set omp-freehand preset balanced
omp plugin config set omp-freehand telemetry ui
omp plugin config set omp-freehand telemetryInterval 8
```

Restart OMP or use `/freehand settings reload`. Discovery changes require restart. This package's manifest declares actual OMP plugin setting schema fields (not invented keys in core `config.yml`). `doctor` confirms whether the runtime consumes them through the exported native loader or the native `plugin config list ... --json` fallback. CLI fallback runs only at startup/reload, never on every turn. It uses a known `omp(.exe)` executable; an explicit `OMP_FREEHAND_NATIVE_CLI=1` opts into PATH fallback if necessary. For explicit `--profile` launches with uncertain CLI scope, that fallback is refused. No raw native lockfile edits.

If neither native reader is available, V40 falls back to legacy profile/session controls; the native settings UI may still list settings but they **are not effective** until reader access is verified. Check `/freehand doctor`. The settings snapshot is reloaded on explicit request or startup, not live-polled. The settings command shows native navigation instructions; no unverified deep-link method is invoked.

| Preference | Default | Purpose |
|---|---|---|
| preset | inherit | Preserve V36 saved preferences. native / balanced / autonomous / raw / off are explicit presets. |
| promptMode | inherit | normal / minimal / freehand / raw override. Explicit native template takes precedence. |
| toolProfile | inherit | native / hybrid / bash / off. Existing restricted legacy toolset cannot be silently widened. Exact custom lists remain legacy/session. |
| skillMode | inherit | catalog / full |
| memoryMode | inherit | native / lean; only hybrid tool exposure; native backend untouched |
| telemetry | inherit | manual / auto / ui. UI-only has no additional model context. |
| telemetryInterval | 8 | Integer 1–128 observed completed turns |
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
| `/freehand settings` | Native settings navigation |
| `/freehand settings reload` | Explicit saved/native settings reload |
| `/freehand configure` | Native choices for session preferences and explicit effort grants |
| `/freehand preset balanced` | Minimal prompt, native tools, catalog skills, compact auto telemetry; no new effort grant |
| `/freehand preset autonomous` | Freehand prompt; same native tool preservation; no new grant |
| `/freehand preset raw` | Raw prompt; same native tool preservation; no new grant |
| `/freehand preset native` | Normal prompt and full skills, manual telemetry |
| `/freehand explore` | Turn/batch groups, bounded original previews, history search, confirmed exact overlay restore |
| `/freehand telemetry ui` | Widget only; no model-facing pulse |
| `/freehand telemetry interval 8` | Session cadence |
| `/freehand statusbar off` | Hide Freehand status |
| `/freehand perf` | Local prompt cache and scan counters, not token savings |
| `/freehand effort max` | Explicit exact-model permission; no automatic effort change, no cost cap |
| `/freehand assistant off` | Experimental assistant overlays remain off |
| `/freehand profile save model` | Preserve legacy exact-model binding if desired |

For your previously successful L-like configuration, use `balanced` and `auto` telemetry, then explicitly grant effort if desired. UI-only telemetry is an alternative for user visibility, **not** equivalent to the L benchmark condition.

## Performance and scope

- Exact one-entry prompt projection cache (bounded input/skill snapshots; compares values, never just object identity). Mutated base/skill text invalidates the hit. Cache miss cost and hit rate are workload-dependent. No provider prompt-cache claims.
- One pass through active messages; combined branch ambiguity/edit scan; skip assistant transformation pass when no candidates. No cached mutable session journal, no polling.
- Read-only help, prompt, skills, breakdown, pulse, models and effort avoid branch reads. Heavy tree accounting remains on demand. Native status update is deduplicated; UI-only telemetry does no work in headless mode.
- No change to OMP compaction, provider permissions, native memory backend, user/project rules, task scaffold or billing. Recursive usage coverage remains incomplete where OMP/provider journals lack data. Native Shake remains upstream-blocked.

Run `npm test` (44 automated local tests, exact V36 parity and mock host); `npm run bench:local` (synthetic local CPU only). See `docs/local-perf-results.json`. These are not live OMP, provider, Windows TUI or RPC integration tests. The included acceptance checklist is `docs/LIVE_TEST.md`; upstream contract drafts are `docs/UPSTREAM.md` (not submitted). No statistically valid model performance claim is made.

## Standalone and rollback

`dist/omp-freehand-v40.ts` is deterministically generated from the same modules, with native plugin settings disabled by default because it is not installed as a plugin. `/freehand` control center, cache, status and legacy profiles still work. Build with `node scripts/build-standalone.mjs`. If native plugin installation fails, use standalone **instead**, after disabling the plugin and removing other Freehand copies. Do not copy the complete source directory into native extension auto-discovery.

To roll back, close OMP and use `omp plugin disable omp-freehand`; verify the native plugin is disabled, restore the original backed-up standalone file to its original path, restart. The `Rollback-Freehand.ps1` script performs this sequence with an explicit backup path and refuses to overwrite an existing target. If native disable is unsupported/fails, resolve it in the native plugin manager first. Legacy profile/history compatibility is preserved; any native plugin settings remain managed by OMP. No automatic update, uninstall or upstream mutation has been performed.
