import {
  RULE_PRESETS,
  PRESET_OVERRIDE_KEYS,
  readNativeSettings,
  writeNativeSetting,
  loadMode,
  parseModelRules,
  resolvedPresetPreferences,
  routingWarnings,
  guardedSettingKeys,
  settingsConflictKeys,
  VERSION,
  activeSessionPresetPins,
  customPresetsFromPreferences,
  removedCustomPresetNames,
  sharedRoleWarnings,
  staleLiveRuleReferences,
} from "../settings.ts";
import type {
  NativePreferences,
  NativeSettingKey,
  PresetTarget,
  RoutingInventory,
  SettingsSnapshot,
} from "../settings.ts";
import { uiAvailable } from "../compat.ts";
import {
  managePresets,
  manageTargetConfigs,
  editNativeSettings,
  formatNativeSettingsReview,
  inactiveSettingNotes,
  confirmUI,
  notifyUI,
  finishWorkspaceDraft,
  workspacePresetAction,
  resetUI,
} from "../ui.ts";
import type { NativeSettingChange, PresetManagerResult, SettingsPage } from "../ui.ts";
import { openSettingsWorkspace } from "../settings-workspace.ts";
import type { WorkspaceAction, WorkspaceActionOptions, WorkspaceTab } from "../settings-workspace.ts";
import { explainConfiguration } from "../guidance.ts";
import type { State } from "../common.ts";
import { withSettingsWriteLock } from "./context.ts";
import type { BaseRuntime, HookCtx } from "./context.ts";
import type { createRouting } from "./routing.ts";
import type { createMode } from "./mode.ts";
import type { createLifecycle } from "./lifecycle.ts";
import { pluralWord } from "../format.ts";

type CommandHandlers = {
  handleRulesCommand: (rawArgs: string, ctx: HookCtx, s?: State) => Promise<unknown>;
  handlePresetCommand: (cmd: string, ctx: HookCtx, s?: State) => Promise<unknown>;
  handleCommand: (args: string, ctx: HookCtx) => Promise<unknown>;
};
type SettingsReloadDeps = BaseRuntime &
  CommandHandlers &
  Pick<ReturnType<typeof createRouting>, "targetPreset" | "telemetryMode" | "explainActive"> &
  Pick<ReturnType<typeof createMode>, "promptRouting"> &
  Pick<ReturnType<typeof createLifecycle>, "retarget">;

export function createSettingsReload(R: SettingsReloadDeps) {
  const options = R.options;
  const isolatedSessions = R.isolatedSessions;
  const get = R.get;
  const sessionPresets = R.sessionPresets;
  const rebuildNext = R.rebuildNext;
  const commandDescription = `Freehand ${VERSION}: open settings (no args) | menu | agents [main|all|names][=preset],… | agents reset | models <pattern=preset>,… | models none | models reset | preset [auto|${RULE_PRESETS.join("|")}|<custom>] | configure | guide | explain | settings | settings advanced | configs | presets | doctor | update | perf | explore | statusbar on/off | telemetry ui | telemetry adaptive | telemetry meter | telemetry interval <n> | status | off | context | hybrid | tools | tools native | tools hybrid | tools bash | tools custom [names] | dynamic status | dynamic allow <names> | dynamic off | telemetry auto | telemetry manual | skills native | skills compact | skills catalog | skills full | skills off | reminders native/off | ttsr native/off | intentTracing native/off | bashOutput native/raw | autoPrune native/off | meterStyle freehand/percent | editTiming immediate/cache-aware/cold-only | mediaEdits drop/off | prompt raw | prompt freehand | prompt minimal | prompt normal | prompt descriptive | prompt context on/off | prompt | cues on/off | access tool/file/both | transcript | transcript safe/full | transcript edit | transcript range [<firstGroup> <lastGroup>] | transcript rollback (review & confirm) | meter details | completion | completion set <JSON argv> | completion off | compaction | compaction native/last-resort/freehand | compaction reserve <n> | effort off | effort <ceiling> | memory | memory native | memory lean | mcp | mcp native | mcp lazy | mcp strict | mcp status | pulse | discovery | resources | resources tree | interventions | breakdown | edits status | edits pause | edits resume | assistant status | assistant on | assistant off | reset`;
  async function reloadPluginSettings(
    ctx: HookCtx,
    s: State | undefined,
    changes: readonly NativeSettingChange[] = [],
    failure?: string,
    preserveUnchanged = false,
  ) {
    const id = ctx.sessionManager.getSessionId();
    const next = await readNativeSettings(ctx.cwd, options.readSettings, options.host);
    const failureText = failure ? `${failure} ` : "";
    if (next.status !== "native") {
      const unverified = changes.length ? `Could not verify: ${changes.map(({ key }) => key).join(", ")}. ` : "";
      return notifyUI(
        ctx,
        `${unverified}${failureText}Native plugin settings unavailable; live configuration unchanged.`,
        "warning",
      );
    }
    // Only claim values that the native settings reader actually confirms.
    const lost = changes.filter(({ key, value }) => next.preferences[key] !== value);
    const kept = changes.filter((change) => !lost.includes(change));
    const outcome =
      (kept.length
        ? `Saved ${kept.map(({ key, value }) => (preserveUnchanged && (key === "targetConfigs" || key === "customPresets") ? key : `${key} = ${value}`)).join(", ")}. `
        : "") +
      (lost.length
        ? `Not kept: ${lost.map(({ key }) => key).join(", ")}. OMP read back different values right after writing them; another OMP session or project plugin override may have replaced them. Close other OMP settings screens and save again. `
        : "") +
      failureText;
    try {
      const previous = s?.nativeSettings ?? isolatedSessions.get(id ?? "")?.snapshot;
      if (preserveUnchanged) {
        const projection = (prefs: NativePreferences) => {
          const target = R.targetPreset(ctx, prefs);
          const resolved = resolvedPresetPreferences(prefs, target);
          return JSON.stringify([
            target,
            resolved.preset,
            resolved.discovery,
            ...PRESET_OVERRIDE_KEYS.map((key) => resolved[key]),
          ]);
        };
        if (projection(previous?.preferences ?? {}) === projection(next.preferences)) {
          if (s) s.nativeSettings = next;
          else {
            const stock = isolatedSessions.get(id ?? "");
            if (stock) stock.snapshot = next;
          }
          return notifyUI(ctx, `${outcome}Current session unchanged.`, failure || lost.length ? "warning" : "info");
        }
      }
      if (s) {
        s.nativeSettings = next;
        s.editsPaused = false;
        s.assistantGrant = undefined;
      } else {
        const stock = isolatedSessions.get(id ?? "");
        if (stock) stock.snapshot = next;
      }
      if (!preserveUnchanged) sessionPresets.delete(id ?? "");
      if (await R.retarget(ctx, true, true)) rebuildNext.add(id ?? "");
      const active = get(ctx);
      if (s && active) resetUI(ctx, active, R.isMainAgent(ctx));
      const applied = active
        ? `Saved/native preferences applied; requested discovery=${loadMode(next.preferences)} (registered=${R.registeredLoadMode}; restart if different). Session-only changes replaced.`
        : "Saved preferences applied: this session now runs stock OMP.";
      return notifyUI(ctx, `${outcome}${applied}`, failure || lost.length ? "warning" : "info");
    } catch (e) {
      return notifyUI(ctx, `${outcome}Reload failed; inspect /freehand status: ${String(e)}`, "warning");
    }
  }
  async function diagnoseRules(ctx: HookCtx, prefs: NativePreferences): Promise<string[]> {
    if (!prefs.agents && !prefs.models) return [];
    try {
      const rules = parseModelRules(prefs.models ?? "", customPresetsFromPreferences(prefs));
      let inventory = null;
      try {
        inventory = (await options.host?.routingInventory?.(ctx, "error" in rules ? [] : rules)) ?? null;
      } catch {
        inventory = null;
      }
      return routingWarnings(prefs, inventory);
    } catch {
      return [];
    } // Incomplete inventory must not reject valid rules.
  }
  // ---- Settings workspace integration -------------------------------------
  const MANAGER_DOC_KEYS = ["customPresets", "targetConfigs"] as const;
  function ignoredManagerDocs(snapshot: SettingsSnapshot) {
    return MANAGER_DOC_KEYS.filter((key) => snapshot.ignored.includes(key));
  }
  type CommitOutcome = {
    committed: number;
    failure?: string;
    conflict?: string;
    removedPreset?: string;
    partialRename?: boolean;
  };
  // Shared optimistic commit for all settings editors. Serialized across
  // the process; fresh preflight + conflict re-read; ordered candidate-validated
  // writes; active-pin and stale-live-reference rejection at commit time. This is
  // NOT a native compare-and-swap: the conflict re-read narrows the race window but
  // a concurrent external write after the last writeNativeSetting can still win.
  async function commitManagerResult(
    ctx: HookCtx,
    s: State | undefined,
    base: SettingsSnapshot,
    result: PresetManagerResult,
    opts: { removedPreset?: string; initialTab?: string; preserveUnchanged?: boolean; allowIgnoredFix?: boolean } = {},
  ): Promise<CommitOutcome | undefined> {
    if (result.kind === "session") {
      await R.handlePresetCommand(`preset ${result.name}`, ctx, s);
      return undefined;
    }
    if (result.kind !== "save" || !result.steps.length) return undefined;
    const touched = result.steps.map((step) => step.key);
    return withSettingsWriteLock(async () => {
      // 1. Fresh preflight: native availability and ignored manager documents.
      const latest = await readNativeSettings(ctx.cwd, options.readSettings, options.host);
      if (latest.status !== "native") {
        notifyUI(
          ctx,
          "Cannot save: native plugin settings are unavailable. Re-open settings; your change was not written.",
          "warning",
        );
        return { committed: 0, failure: "native-unavailable" };
      }
      // Advanced can repair invalid fields, but only the exact values reviewed.
      const repairs = new Set<NativeSettingKey>();
      const guarded = guardedSettingKeys(touched);
      if (opts.allowIgnoredFix) {
        for (const key of touched) {
          const fingerprint = base.ignoredFingerprints?.[key];
          if (fingerprint !== undefined && fingerprint === latest.ignoredFingerprints?.[key]) repairs.add(key);
        }
      }
      const ignored = ignoredManagerDocs(latest).filter(
        (key) => !opts.allowIgnoredFix || (guarded.has(key) && !repairs.has(key)),
      );
      if (ignored.length) {
        notifyUI(
          ctx,
          `Cannot save while these saved documents are invalid/ignored: ${ignored.join(", ")}. Fix them explicitly in Advanced settings or the native plugin CLI before editing; Freehand will not replace invalid text silently.`,
          "warning",
        );
        return { committed: 0, failure: "ignored-documents" };
      }
      const guard = settingsConflictKeys(base, latest, touched, repairs);
      if (!guard.ok) {
        notifyUI(ctx, guard.reason, "warning");
        return { committed: 0, conflict: guard.reason };
      }
      // A rename can write the same key twice. Compare each step with its predecessor.
      const projected = { ...latest.preferences };
      const effectiveSteps = result.steps.filter(({ key, value }) => {
        if (projected[key] === value) return false;
        projected[key] = value;
        return true;
      });
      if (!effectiveSteps.length) return { committed: 0 };
      // 3. Commit-time active pin + stale live-reference rejection. Derive the set
      //    of preset names that disappear from the library across the whole ordered
      //    write (delete removes one; rename adds the new name, rewrites references,
      //    then removes the old). The UI also blocks these, but pins and live overrides
      //    can change between review and commit, so re-check authoritatively here
      //    before any byte is written.
      const pinMap = activeSessionPresetPins(sessionPresets);
      const affectedNames = new Set<string>();
      if (opts.removedPreset) affectedNames.add(opts.removedPreset);
      if (result.removedPreset) affectedNames.add(result.removedPreset);
      if (touched.includes("customPresets")) {
        const beforeText = latest.preferences.customPresets;
        const finalCustom = result.steps
          .filter((step) => step.key === "customPresets")
          .map((step) => String(step.value))
          .at(-1);
        for (const name of removedCustomPresetNames(
          typeof beforeText === "string" ? beforeText : undefined,
          finalCustom,
        ))
          affectedNames.add(name);
      }
      for (const name of affectedNames) {
        const pins = [...pinMap.values()].filter((p) => p === name).length;
        if (pins > 0) {
          notifyUI(
            ctx,
            `Preset ${name} is pinned by ${pins} active ${pluralWord(pins, "session")} (/freehand preset). Run /freehand preset auto in those sessions or re-select, then remove or rename again. No settings were written.`,
            "warning",
          );
          return { committed: 0, failure: "active-pin" };
        }
        // A live process override (agents/models) naming the removed/renamed-away
        // preset would dangle after the library change. Block and direct to reset.
        const stale = staleLiveRuleReferences(
          [name],
          customPresetsFromPreferences(latest.preferences),
          R.liveAgentScope,
          R.liveModelRules,
        );
        if (stale.length) {
          notifyUI(
            ctx,
            `Preset ${name} is still referenced by a live process override (${stale.join(", ")}). Run /freehand agents reset and /freehand models reset to return to saved settings, then apply this change again. No settings were written.`,
            "warning",
          );
          return { committed: 0, failure: "stale-live-reference" };
        }
      }
      // 4. Ordered writes with an accumulating candidate so every intermediate
      //    value is validated against the full post-step preferences. Rename is a
      //    non-atomic add-new/rewrite-refs/drop-old sequence; a mid-sequence failure
      //    is not rolled back (the add may already be durable) — report completed
      //    steps and tell the user to reopen and reconcile.
      let candidate: NativePreferences = { ...latest.preferences };
      let saved = 0;
      let failure: string | undefined;
      let partialRename = false;
      const isRenameSequence = effectiveSteps.filter((k) => k.key === "customPresets").length >= 2;
      for (const { key, value } of effectiveSteps) {
        candidate = { ...candidate, [key]: value };
        try {
          await writeNativeSetting(ctx.cwd, key, value, options.writeSetting, options.host, candidate);
          saved++;
        } catch (e) {
          failure = `Freehand could not save ${key}: ${String(e)}`;
          if (isRenameSequence && saved > 0) partialRename = true;
          break;
        }
      }
      if (!saved) {
        notifyUI(ctx, failure ?? "No settings saved.", "warning");
        return { committed: 0, failure };
      }
      // 5. Detect an actual library removal from the parsed before/after diff so
      //    post-write pin/reference recheck uses ground truth, not just metadata.
      let committedRemoved: string | undefined;
      if (touched.includes("customPresets")) {
        const beforeText = base.preferences.customPresets;
        const afterText = result.steps
          .filter((step) => step.key === "customPresets")
          .map((step) => String(step.value))
          .at(-1);
        const removed = removedCustomPresetNames(typeof beforeText === "string" ? beforeText : undefined, afterText);
        if (removed.length) committedRemoved = removed[0];
      }
      const finalValues = new Map<NativeSettingChange["key"], NativeSettingChange["value"]>();
      for (const { key, value } of effectiveSteps.slice(0, saved)) finalValues.set(key, value);
      const changes = [...finalValues].map(([key, value]) => ({ key, value }));
      const note = partialRename
        ? `${failure}. ${saved} of ${effectiveSteps.length} ordered steps completed; the rename may be partially applied (new preset added, references rewritten, or old name not yet removed). Reopen Settings › Presets to reconcile; do not rename again from the stale list.`
        : failure
          ? `${failure}. No remaining settings were attempted.`
          : undefined;
      // 6. Reload with project-masking readback. Manager/workspace commits keep
      //    an unchanged session intact by default; Advanced opts out because its
      //    confirmation promises saved preferences replace session-only changes.
      await reloadPluginSettings(ctx, s, changes, note, opts.preserveUnchanged ?? true);
      return { committed: saved, failure, removedPreset: committedRemoved, partialRename };
    });
  }
  // Build the authoritative workspace options for the current session/context.
  async function buildWorkspaceOptions(
    ctx: HookCtx,
    s: State | undefined,
    active: PresetTarget,
    initialTab?: WorkspaceActionOptions["initialTab"],
  ): Promise<{ options: WorkspaceActionOptions; snapshot: SettingsSnapshot } | undefined> {
    const snapshot = await readNativeSettings(ctx.cwd, options.readSettings, options.host);
    const prefs = snapshot.preferences;
    const id = ctx?.sessionManager?.getSessionId?.();
    const sessionPin = id ? sessionPresets.get(id) : undefined;
    const activeSessionPins = activeSessionPresetPins(sessionPresets);
    let inventory: RoutingInventory = {};
    try {
      inventory = (await options.host?.routingInventory?.(ctx, [])) ?? {};
    } catch {
      inventory = {};
    }
    const explainActive = s ? R.explainActive(s) : undefined;
    const explain = explainConfiguration({ target: active, preferences: prefs, active: explainActive });
    const diagnostics = [
      ...(await diagnoseRules(ctx, {
        ...prefs,
        ...(R.liveAgentScope ? { agents: R.liveAgentScope } : {}),
        ...(R.liveModelRules ? { models: R.liveModelRules } : {}),
      })),
      ...sharedRoleWarnings(prefs, inventory),
    ];
    const opts: WorkspaceActionOptions = {
      snapshot,
      inventory,
      active,
      liveAgents: R.liveAgentScope,
      liveModels: R.liveModelRules,
      sessionPin,
      activeSessionPins,
      diagnostics,
      explain,
      initialTab,
    };
    return { options: opts, snapshot };
  }
  // Shared tail for workspace preset/draft results: a session pick routes to /freehand preset,
  // an unconfirmed save asks exactly once, and every save goes through the guarded commit.
  async function finishWorkspaceResult(
    ctx: HookCtx,
    s: State | undefined,
    snapshot: SettingsSnapshot,
    result: PresetManagerResult | undefined,
  ): Promise<boolean> {
    if (!result) return true;
    if (result.kind === "session") {
      await R.handlePresetCommand(`preset ${result.name}`, ctx, s);
      return true;
    }
    if (result.kind === "save" && !result.confirmed) {
      if (
        !(await confirmUI(
          ctx,
          result.title,
          `${result.review}\n\nSave to your OMP user preferences for omp-freehand? If this changes the active configuration, it is reloaded.`,
        ))
      )
        return true;
    }
    await commitManagerResult(ctx, s, snapshot, result, { removedPreset: result.removedPreset });
    return true;
  }
  // Open the custom settings workspace. Returns true when the workspace handled
  // the request; false when the custom overlay is a no-op/unsupported (including RPC/headless), then the caller runs the native settings dialog.
  async function openWorkspace(
    ctx: HookCtx,
    s: State | undefined,
    active: PresetTarget,
    initialTab?: WorkspaceTab,
  ): Promise<boolean> {
    if (!uiAvailable(ctx) || typeof ctx.ui.custom !== "function") return false;
    const built = await buildWorkspaceOptions(ctx, s, active, initialTab);
    if (!built) return false;
    const { options: opts, snapshot } = built;
    let action: WorkspaceAction | undefined;
    try {
      action = await openSettingsWorkspace(ctx as unknown as Parameters<typeof openSettingsWorkspace>[0], opts);
    } catch {
      // Custom overlay unsupported (e.g. RPC/headless/no custom UI): fall back.
      return false;
    }
    if (action === undefined) return false; // RPC / unsupported / no-op fallback
    const selected = action as WorkspaceAction | { kind: "freehand-command"; command: string };
    switch (selected.kind) {
      case "cancel":
        return true;
      case "freehand-command":
        await R.handleCommand(selected.command, ctx);
        return true;
      case "advanced":
        await savePluginSettings(ctx, s);
        return true;
      case "reload":
        await reloadPluginSettings(ctx, s);
        return true;
      case "reset-rules":
        await R.handleRulesCommand(selected.rule === "agents" ? "agents reset" : "models reset", ctx, s);
        return true;
      case "session-preset":
        await R.handlePresetCommand(`preset ${selected.name}`, ctx, s);
        return true;
      case "preset-action":
        return finishWorkspaceResult(
          ctx,
          s,
          snapshot,
          await workspacePresetAction(
            ctx,
            snapshot.preferences,
            selected.name,
            selected.action,
            opts.activeSessionPins,
          ),
        );
      case "reset-all-targets":
        await commitManagerResult(ctx, s, snapshot, {
          kind: "save",
          title: "Reset all model & role configs",
          review:
            "Remove all saved model and role configs. Targets fall back to Models and Agents rules, and run stock OMP when none assigns a preset.",
          steps: [{ key: "targetConfigs", value: JSON.stringify({ model: {}, role: {} }) }],
          confirmed: true,
        });
        return true;
      case "edit-target":
        return finishWorkspaceResult(
          ctx,
          s,
          snapshot,
          await finishWorkspaceDraft(ctx, snapshot.preferences, selected, opts.inventory.roleModels),
        );
    }
    return true;
  }
  async function savePluginSettings(ctx: HookCtx, s?: State) {
    const snapshot = await readNativeSettings(ctx.cwd, options.readSettings, options.host);
    if (snapshot.status !== "native")
      return notifyUI(
        ctx,
        "Cannot read installed Freehand settings in this OMP session. Run /freehand settings status for diagnostics or /freehand configure for session-only changes.",
        "warning",
      );
    const changes = await editNativeSettings(ctx, snapshot.preferences);
    if (!changes.length) return;
    const candidate = { ...snapshot.preferences };
    for (const { key, value } of changes) candidate[key] = value;
    const warnings = changes.some(({ key }) => key === "agents" || key === "models")
      ? await diagnoseRules(ctx, candidate)
      : [];
    const review = formatNativeSettingsReview(snapshot.preferences, changes);
    const inactive = inactiveSettingNotes(
      candidate,
      changes.map(({ key }) => key),
    );
    const advisory =
      (warnings.length ? `\n\nCheck these rules before saving:\n${warnings.join("\n")}` : "") +
      (inactive.length ? `\n\n${inactive.join("\n")}` : "");
    if (
      !(await confirmUI(
        ctx,
        changes.length === 1 ? "Save Freehand plugin setting" : "Save Freehand plugin settings",
        `Save to your OMP user preferences for omp-freehand?\n\n${review}${advisory}\n\nReloading replaces session-only Freehand changes; discovery changes require restart.`,
      ))
    )
      return;
    // The confirmation above is the only one. The guarded commit writes in
    // editor order (custom presets precede selectors in SETTINGS_SCHEMA and
    // form order, so a routed preset exists before a selector referencing it),
    // re-checks this snapshot against a fresh read inside the write lock, and
    // reloads exactly the steps that were saved.
    await commitManagerResult(
      ctx,
      s,
      snapshot,
      {
        kind: "save",
        title: changes.length === 1 ? "Save Freehand plugin setting" : "Save Freehand plugin settings",
        review: `${review}${advisory}`,
        steps: changes,
        confirmed: true,
      },
      { preserveUnchanged: false, allowIgnoredFix: true },
    );
  }
  // Settings › Manage presets and /freehand presets. Steps are written in order so every
  // intermediate state stays valid (a rename adds the new name, retargets rules, then drops the old).
  async function managePresetsPage(ctx: HookCtx, s: State | undefined, page: SettingsPage, active: PresetTarget) {
    const snapshot = await readNativeSettings(ctx.cwd, options.readSettings, options.host);
    if (snapshot.status !== "native")
      return notifyUI(
        ctx,
        "Cannot read installed Freehand settings in this OMP session. Run /freehand settings status for diagnostics.",
        "warning",
      );
    let result;
    if (page === "configs" || page === "select-model" || page === "select-role") {
      if (snapshot.ignored.includes("targetConfigs"))
        return notifyUI(ctx, "The saved model/role config document is invalid. No changes made.", "warning");
      let inventory: RoutingInventory = {};
      try {
        inventory = (await options.host?.routingInventory?.(ctx, [])) ?? {};
      } catch {
        /* the picker still lists saved targets when OMP listing fails */
      }
      result = await manageTargetConfigs(
        ctx,
        snapshot.preferences,
        inventory,
        page === "select-model" ? "model" : page === "select-role" ? "role" : undefined,
        active,
      );
    } else result = await managePresets(ctx, snapshot.preferences, activeSessionPresetPins(sessionPresets));
    if (!result) return;
    if (result.kind === "session") return R.handlePresetCommand(`preset ${result.name}`, ctx, s);
    if (
      !(await confirmUI(
        ctx,
        result.title,
        `${result.review}\n\nSave to your OMP user preferences for omp-freehand? If this changes the active configuration, it is reloaded.`,
      ))
    )
      return;
    if (result.steps.some((step) => step.key === "targetConfigs")) {
      const latest = await readNativeSettings(ctx.cwd, options.readSettings, options.host);
      if (
        latest.status !== "native" ||
        latest.ignored.includes("targetConfigs") ||
        latest.preferences.targetConfigs !== snapshot.preferences.targetConfigs
      ) {
        return notifyUI(
          ctx,
          "Model or role configurations changed while the editor was open. Re-open the editor to avoid overwriting them.",
          "warning",
        );
      }
    }
    // Final write goes through the shared guarded commit (write lock, conflict guard,
    // ignored-document, active-pin and stale-reference checks), same as the workspace.
    await commitManagerResult(ctx, s, snapshot, result, { removedPreset: result.removedPreset });
  }
  // Settings this session resolves against: live state, else the stock snapshot, else a fresh read.
  async function sessionPreferences(ctx: HookCtx, s?: State): Promise<NativePreferences> {
    if (s) return s.nativeSettings?.preferences ?? {};
    const id = ctx?.sessionManager?.getSessionId?.();
    const snapshot = id ? isolatedSessions.get(id)?.snapshot : undefined;
    if (snapshot) return snapshot.preferences;
    try {
      return (await readNativeSettings(ctx.cwd, options.readSettings, options.host)).preferences;
    } catch {
      return {};
    }
  }
  return {
    commandDescription,
    reloadPluginSettings,
    diagnoseRules,
    MANAGER_DOC_KEYS,
    ignoredManagerDocs,
    commitManagerResult,
    buildWorkspaceOptions,
    finishWorkspaceResult,
    openWorkspace,
    savePluginSettings,
    managePresetsPage,
    sessionPreferences,
  };
}
