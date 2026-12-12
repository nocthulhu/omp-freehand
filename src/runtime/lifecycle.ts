import { lstatSync, unlinkSync, rmSync } from "node:fs";
import { dirname, basename } from "node:path";

import {
  readNativeSettings,
  effectiveUi,
  loadMode,
  mergePreferences,
  resolveModeSettings,
  resolveReminderSettings,
  VERSION,
} from "../settings.ts";
import type { PresetTarget, SettingsSnapshot } from "../settings.ts";
import { resetFreehandReminderState } from "../reminders.ts";
import { reclaimableSummary } from "../resources.ts";
import { resolveProfilePath } from "../compat.ts";
import { clearUI, notifyUI, refreshStatus, resetUI } from "../ui.ts";
import { TOOL, isRestricted, modelKey, effortCeilingEligible, readProfile } from "../common.ts";
import type { SavedProfile, State } from "../common.ts";
import { discardTranscript } from "../context.ts";
import type { SessionStopEvent } from "../completion-check.ts";
import type { BaseRuntime, HookCtx } from "./context.ts";
import type { createRouting } from "./routing.ts";
import type { createMode } from "./mode.ts";
import type { createUsageEdits } from "./edits.ts";
import type { createToolProfile } from "./profile.ts";
import type { createContextTool } from "./tool.ts";
import type { createTransactions } from "./transactions.ts";

type LifecycleDeps = BaseRuntime &
  Pick<ReturnType<typeof createRouting>, "targetPreset" | "setActivePreset" | "presetPreferences" | "reminderState"> &
  Pick<ReturnType<typeof createMode>, "applyMode" | "syncNative" | "clearNative"> &
  Pick<ReturnType<typeof createUsageEdits>, "readOmpNotes"> &
  Pick<ReturnType<typeof createToolProfile>, "apply"> &
  Pick<ReturnType<typeof createContextTool>, "register"> &
  Pick<ReturnType<typeof createTransactions>, "reviewRecoveredTransaction">;

export function createLifecycle(R: LifecycleDeps) {
  const pi = R.pi;
  const options = R.options;
  const states = R.states;
  const sessionAgents = R.sessionAgents;
  const isolatedSessions = R.isolatedSessions;
  const native = R.native;
  const completionCheck = R.completionCheck;
  const isMainAgent = R.isMainAgent;
  const get = R.get;
  const sessionPresets = R.sessionPresets;
  const runtimes = R.runtimes;
  const rt = R.rt;
  function scopedRows(saved: SavedProfile): SavedProfile[] {
    const { modelProfiles, ...primary } = saved;
    return [primary, ...(modelProfiles ?? [])];
  }
  // The live session configuration as a saved profile (profile save / model binding).
  function sessionSnapshot(s: State, onlyModel: string | null): SavedProfile {
    return {
      version: 1,
      profile: s.profile,
      memoryMode: s.memoryMode,
      promptMode: s.promptMode,
      skillMode: s.skillMode,
      autoTelemetry: s.autoTelemetry,
      effortGrant: s.profile !== "off" ? (s.effortGrant ?? null) : null,
      ...(onlyModel ? { onlyModel } : {}),
      ...(s.customTools ? { customTools: s.customTools } : {}),
      ...(s.cues ? { cues: s.cues } : {}),
      ...(typeof s.meter === "boolean" ? { meter: s.meter } : {}),
      ...(s.meterStyle ? { meterStyle: s.meterStyle } : {}),
      ...(s.editTiming ? { editTiming: s.editTiming } : {}),
      ...(s.contextAccess ? { contextAccess: s.contextAccess } : {}),
      ...(s.transcriptScope ? { transcriptScope: s.transcriptScope } : {}),
      ...(s.compactionMode ? { compactionMode: s.compactionMode } : {}),
      ...(typeof s.compactionReserve === "number" ? { compactionReserve: s.compactionReserve } : {}),
      ...(typeof s.promptProjectContext === "boolean" ? { promptProjectContext: s.promptProjectContext } : {}),
      ...(s.reminders ? { reminders: s.reminders } : {}),
      ...(s.ttsr ? { ttsr: s.ttsr } : {}),
      ...(s.intentTracing ? { intentTracing: s.intentTracing } : {}),
      ...(s.bashOutput ? { bashOutput: s.bashOutput } : {}),
      ...(s.autoPrune ? { autoPrune: s.autoPrune } : {}),
    };
  }
  async function restoreProfile(s: State, ctx: HookCtx, saved: SavedProfile | null) {
    const legacy = saved?.onlyModel ? scopedRows(saved).find((row) => row.onlyModel === modelKey(ctx)) : saved;
    // A model rule or session preset names this model explicitly, so a missing
    // legacy model binding does not turn it off.
    const explicit =
      s.presetSource === "model" ||
      s.presetSource === "session" ||
      s.presetSource === "role-config" ||
      s.presetSource === "model-config";
    const pref = R.presetPreferences(s);
    const selected = mergePreferences<SavedProfile>(legacy, !!saved?.onlyModel && !legacy && !explicit, pref);
    // Discard a transient export before changing its owning profile. Historical edits
    // remain in the branch journal; off mode does not apply those edits.
    discardTranscript(s);
    s.active = [];
    s.assistantRows = undefined;
    s.assistantDiagnostics = undefined;
    s.assistantReplay = undefined;
    s.assistantApplied = 0;
    s.layout = undefined;
    s.ambiguousIds = undefined;
    s.editedIds = undefined;
    s.cleanupOpportunityOpen = false;
    s.catalog = [];
    s.promptReport = undefined;
    s.lastFooter = undefined;
    s.promptCache = undefined;
    if (
      s.presetSource === "role-config" ||
      s.presetSource === "model-config" ||
      pref.contextEditing === "paused" ||
      pref.contextEditing === "enabled"
    )
      s.editsPaused = pref.contextEditing === "paused";
    s.uiPrefs = effectiveUi(pref);
    s.memoryMode = selected?.memoryMode ?? "native";
    s.promptMode = selected?.promptMode ?? "normal";
    s.skillMode = selected?.skillMode ?? "full";
    s.autoTelemetry = selected?.autoTelemetry ?? false;
    if (s.uiPrefs.uiTelemetry) s.autoTelemetry = false;
    R.applyMode(s, resolveModeSettings(pref, selected));
    rt(s).reminderSettings = resolveReminderSettings(pref);
    resetFreehandReminderState(R.reminderState(s), "all", Date.now());
    rt(s).reminderBatch = undefined;
    // Apply session-only native overrides before the profile's setActiveTools
    // triggers a base-prompt rebuild, so skill/compaction policy is in force.
    const requestedProfile = selected?.profile ?? (saved?.onlyModel ? "off" : "context");
    const scoped = s.presetSource === "role-config" || s.presetSource === "model-config";
    const noBash =
      scoped &&
      (requestedProfile === "hybrid" || requestedProfile === "bash") &&
      !(isRestricted(s.profile) ? s.original : pi.getActiveTools()).includes("bash");
    const targetProfile = noBash ? "context" : requestedProfile;
    if (noBash)
      notifyUI(
        ctx,
        "Freehand: this agent has no Bash. Tool access uses its OMP selection; the rest of its configuration still applies.",
        "info",
      );
    await R.syncNative(s, ctx, targetProfile);
    // A meter defaults to every turn (FreeHand) unless an interval was set explicitly.
    if (s.meter && typeof pref.telemetryInterval !== "number") s.uiPrefs = { ...s.uiPrefs, telemetryInterval: 1 };
    s.effortGrant = undefined;
    s.customTools = selected?.customTools;
    const g = selected?.effortGrant;
    if (
      selected?.profile !== "off" &&
      g &&
      g.modelKey === modelKey(ctx) &&
      effortCeilingEligible(ctx, g.ceiling, pi.getThinkingLevel())
    )
      s.effortGrant = g;
    s.ompNotes = (await R.readOmpNotes(ctx)) ?? undefined;
    try {
      await R.apply(s, targetProfile);
    } catch (e) {
      const fallback = saved?.onlyModel ? "off" : "context";
      s.memoryMode = "native";
      s.promptMode = "normal";
      s.skillMode = "full";
      s.autoTelemetry = false;
      s.effortGrant = undefined;
      s.customTools = undefined;
      notifyUI(
        ctx,
        `Saved profile could not be applied; falling back to ${saved?.onlyModel ? "off" : "context-only"}: ${String(e)}`,
        "warning",
      );
      await R.syncNative(s, ctx, fallback);
      await R.apply(s, fallback);
    }
    s.lastModel = modelKey(ctx);
  }
  // Freehand stays out of a stock session: no state or hooks, and leaked
  // ancestor overrides restored to their baselines for this session.
  async function isolateSession(
    ctx: HookCtx,
    id: string,
    snapshot: SettingsSnapshot | undefined,
    target: PresetTarget,
  ) {
    const known = isolatedSessions.get(id);
    if (known) {
      known.snapshot = snapshot;
      known.target = target;
      return;
    }
    const stock = { snapshot, target, rebuild: false };
    isolatedSessions.set(id, stock);
    try {
      stock.rebuild = (await native.isolate(ctx)).promptAffected;
    } catch {
      /* fail closed: no state or hooks */
    }
  }
  async function activateSession(ctx: HookCtx, id: string, s: State): Promise<boolean> {
    const agent = ctx.agent;
    states.set(id, s);
    sessionAgents.set(id, {
      kind: agent?.kind,
      name: agent?.kind === "sub" && typeof agent.name === "string" ? agent.name.trim().toLowerCase() : undefined,
    });
    const profileLocation = await (options.resolvePath ?? (() => resolveProfilePath(options.host?.getAgentDir)))();
    s.profileLocation = profileLocation;
    try {
      R.register(loadMode(s.nativeSettings?.preferences ?? {}));
    } catch (e) {
      states.delete(id);
      sessionAgents.delete(id);
      if (isMainAgent(ctx)) notifyUI(ctx, `Freehand startup refused: ${String(e)}`, "warning");
      return false;
    }
    let saved: SavedProfile | null = null;
    try {
      saved = readProfile(profileLocation.path);
    } catch (e) {
      if (isMainAgent(ctx)) notifyUI(ctx, `Freehand profile ignored: ${String(e)}`, "warning");
    }
    s.savedScope = saved?.onlyModel ? saved : undefined;
    await restoreProfile(s, ctx, saved);
    R.reviewRecoveredTransaction(s, ctx);
    return true;
  }
  function newState(): State {
    const original = pi.getActiveTools().filter((t) => t !== TOOL);
    return {
      memoryMode: "native",
      promptMode: "normal",
      skillMode: "full",
      catalog: [],
      profile: "off",
      original,
      active: [],
      started: Date.now(),
      samples: [],
      observedTurns: 0,
      autoTelemetry: false,
      telemetryPrepared: 0,
    };
  }
  pi.on("session_start", async (_event: unknown, ctx) => {
    const agent = ctx?.agent;
    if (agent?.kind !== "main" && agent?.kind !== "sub") return;
    const id = ctx.sessionManager.getSessionId();
    if (!id) return;
    if (states.has(id)) return;
    const s = newState();
    s.nativeSettings = await readNativeSettings(
      ctx.cwd,
      options.nativeSettings === true,
      options.readSettings,
      options.host,
    );
    s.uiPrefs = effectiveUi(s.nativeSettings.preferences);
    const target = R.targetPreset(ctx, s.nativeSettings.preferences);
    if (target.preset === "stock") return isolateSession(ctx, id, s.nativeSettings, target);
    R.setActivePreset(s, target);
    if (isMainAgent(ctx) && s.nativeSettings.ignored.length)
      notifyUI(
        ctx,
        `Freehand: invalid native preferences ignored (${s.nativeSettings.ignored.join(", ")}); /freehand doctor`,
        "warning",
      );
    if (isMainAgent(ctx) && options.nativeSettings && s.nativeSettings.status !== "native")
      notifyUI(
        ctx,
        "Freehand: native plugin settings unavailable; using scoped legacy preferences. /freehand doctor",
        "warning",
      );
    if (!(await activateSession(ctx, id, s))) return;
    refreshStatus(ctx, s, modelKey(ctx), isMainAgent(ctx));
    if (isMainAgent(ctx) && !s.uiPrefs?.quietStartup)
      notifyUI(ctx, `Freehand ${VERSION}: ${s.profile}; effort=${s.effortGrant?.ceiling ?? "off"}. /freehand`, "info");
  });
  function removeTemporaryTranscript(s: State) {
    const r = runtimes.get(s);
    if (r?.path && r.pathKind === "temp") {
      try {
        const dir = dirname(r.path);
        if (basename(dirname(dir)) === "omp-freehand") rmSync(dir, { recursive: true, force: true });
        else unlinkSync(r.path);
      } catch {
        /* best effort: temp cleanup */
      }
    }
  }
  // Re-resolve the session's preset when its model, the agent/model rules, or
  // a session preset changed. Returns true when the base prompt must be rebuilt.
  async function retarget(ctx: HookCtx, force = false, quiet = false): Promise<boolean> {
    const id = ctx?.sessionManager?.getSessionId?.();
    if (!id) return false;
    const s = get(ctx);
    if (!s) {
      const stock = isolatedSessions.get(id);
      if (!stock) return false;
      const { snapshot } = stock;
      const target = R.targetPreset(ctx, snapshot?.preferences),
        preset = target.preset;
      if (preset === "stock") {
        stock.target = target;
        return false;
      }
      // Stock → Freehand: drop the isolation records, then start as a fresh session.
      try {
        await native.clear(ctx);
      } catch {
        /* overrides die with the session */
      }
      isolatedSessions.delete(id);
      const next = newState();
      next.nativeSettings = snapshot;
      next.uiPrefs = effectiveUi(snapshot?.preferences ?? {});
      R.setActivePreset(next, target);
      if (!(await activateSession(ctx, id, next))) {
        await isolateSession(ctx, id, snapshot, target);
        return false;
      }
      if (!quiet)
        notifyUI(ctx, `Freehand: preset ${preset} (${target.source}) for ${modelKey(ctx) ?? "this model"}.`, "info");
      return true;
    }
    const target = R.targetPreset(ctx, s.nativeSettings?.preferences),
      preset = target.preset;
    const exact = target.source === "role-config" || target.source === "model-config";
    if (!force && preset === s.preset && target.source === s.presetSource && (!exact || target.rule === s.presetRule)) {
      s.presetRule = target.rule;
      return false;
    }
    if (preset === "stock") {
      // Freehand → stock: restore the native tool selection and every override.
      try {
        discardTranscript(s);
      } catch {
        /* temporary transcript cleanup is best effort */
      }
      await R.apply(s, "off");
      await R.clearNative(s, ctx);
      removeTemporaryTranscript(s);
      resetUI(ctx, s, isMainAgent(ctx));
      states.delete(id);
      sessionAgents.delete(id);
      runtimes.delete(s);
      await isolateSession(ctx, id, s.nativeSettings, target);
      if (!quiet) notifyUI(ctx, `Freehand: stock OMP (${target.source}) for ${modelKey(ctx) ?? "this model"}.`, "info");
      return true;
    }
    R.setActivePreset(s, target);
    let saved: SavedProfile | null = null;
    try {
      saved = readProfile(s.profileLocation?.path ?? null);
    } catch {
      /* keep the model scope only */
    }
    s.savedScope = saved?.onlyModel ? saved : undefined;
    await restoreProfile(s, ctx, saved);
    if (!quiet)
      notifyUI(
        ctx,
        `Freehand: preset ${preset} (${target.source}) for ${modelKey(ctx) ?? "this model"}: ${s.profile}.`,
        "info",
      );
    return true;
  }
  // Sessions whose next prompt must be rebuilt after a command switched presets.
  const rebuildNext = R.rebuildNext;
  // Force one base-prompt rebuild so the prompt matches the current overrides.
  async function rebuiltPrompt(ctx: HookCtx, current: unknown): Promise<string[] | undefined> {
    if (
      typeof ctx?.hideSkill !== "function" ||
      typeof ctx?.unhideSkill !== "function" ||
      typeof ctx?.getSystemPrompt !== "function"
    )
      return undefined;
    try {
      await ctx.hideSkill("__freehand_noop__");
      await ctx.unhideSkill("__freehand_noop__");
      const rebuilt = await ctx.getSystemPrompt();
      const next = Array.isArray(rebuilt) ? rebuilt : [rebuilt];
      const previous = Array.isArray(current) ? current : [current];
      return next.length !== previous.length || next.some((block, index) => block !== previous[index])
        ? next
        : undefined;
    } catch {
      return undefined;
    }
  }
  function observeCleanupOpportunity(s: State, actionable: boolean) {
    if (!actionable || s.editsPaused) {
      s.cleanupOpportunityOpen = false;
      return;
    }
    if (s.cleanupOpportunityOpen) return;
    s.cleanupOpportunityOpen = true;
    const perf = (s.perf ??= {
      promptHits: 0,
      promptMisses: 0,
      promptBypasses: 0,
      contextScans: 0,
      contextMessages: 0,
      branchEntries: 0,
    });
    perf.missedOpportunities = (perf.missedOpportunities ?? 0) + 1;
  }
  function clearTransient(ctx: HookCtx) {
    const s = get(ctx);
    if (s) {
      const prev = runtimes.get(s);
      runtimes.set(s, { path: prev?.path, pathKind: prev?.pathKind, localUrl: prev?.localUrl });
      s.interventionCounts = undefined;
      try {
        discardTranscript(s);
      } catch {
        /* temporary file may need manual cleanup */
      }
      s.active = [];
      s.assistantRows = undefined;
      s.assistantGrant = undefined;
      s.assistantDiagnostics = undefined;
      s.assistantReplay = undefined;
      s.assistantRecovery = undefined;
      s.assistantApplied = 0;
      s.layout = undefined;
      s.ambiguousIds = undefined;
      s.editedIds = undefined;
      s.samples = [];
      s.observedTurns = 0;
      s.telemetryPrepared = 0;
      s.lastFooter = undefined;
      s.coldCachePending = undefined;
      s.cleanupOpportunityOpen = false;
      s.lastAlertKey = undefined;
      s.catalog = [];
      s.promptReport = undefined;
      s.promptCache = undefined;
      s.effortGrant = undefined;
      resetUI(ctx, s, isMainAgent(ctx));
      refreshStatus(ctx, s, modelKey(ctx), isMainAgent(ctx));
    } else if (isMainAgent(ctx)) clearUI(ctx);
  }
  for (const name of ["ttsr_triggered", "todo_reminder", "auto_compaction_start", "auto_retry_start"] as const) {
    pi.on(name, (_event: { reason?: unknown }, ctx) => {
      const s = get(ctx);
      if (!s || s.profile === "off") return;
      const counts = (s.interventionCounts ??= {});
      counts[name] = (counts[name] ?? 0) + 1;
      if (name === "auto_compaction_start") {
        const rec = reclaimableSummary(s);
        observeCleanupOpportunity(s, !s.editsPaused && rec.eligibleCount > 0 && rec.reclaimableChars >= 2000);
      }
    });
  }
  // compaction=last-resort is enforced by session-only native overrides
  // (compaction.thresholdPercent and compaction.idleEnabled) in syncNative().
  // There is no pre-compact veto and no auto-compaction reason correlation.
  pi.on("session_clear", (_event: unknown, ctx) => {
    completionCheck.clear(ctx);
    clearTransient(ctx);
  });
  pi.on("session_switch", (_event: unknown, ctx) => {
    completionCheck.clear(ctx);
    clearTransient(ctx);
  });
  pi.on("session_branch", (_event: unknown, ctx) => {
    completionCheck.clear(ctx);
    clearTransient(ctx);
  });
  pi.on("session_tree", (_event: unknown, ctx) => {
    completionCheck.clear(ctx);
    clearTransient(ctx);
  });
  // Observe successful compaction. The only pre-compact hook is the opt-in
  // compaction=last-resort deferral above; no nested compaction from a tool.
  pi.on("session_compact", (_event: unknown, ctx) => {
    const s = get(ctx);
    if (!s) return;
    s.active = [];
    s.assistantRows = undefined;
    s.assistantDiagnostics = undefined;
    s.assistantReplay = undefined;
    s.assistantApplied = 0;
    s.layout = undefined;
    s.ambiguousIds = undefined;
    s.editedIds = undefined;
    s.cleanupOpportunityOpen = false;
    resetFreehandReminderState(R.reminderState(s), "all", Date.now());
    rt(s).reminderBatch = undefined;
    s.lastFooter = undefined;
    s.coldCachePending = undefined;
    s.lastAlertKey = undefined;
    try {
      discardTranscript(s);
    } catch {
      notifyUI(ctx, "Freehand: temporary transcript cleanup failed; discard it before exporting again.", "warning");
    }
    // Preserve model-specific effort, profile, catalog, usage, and branch journal.
  });
  pi.on("agent_view_changed", (event: { agentId?: unknown }, ctx) => {
    const s = get(ctx);
    if (!s) return;
    if (event?.agentId) {
      resetUI(ctx, s, isMainAgent(ctx));
      return;
    }
    refreshStatus(ctx, s, modelKey(ctx), isMainAgent(ctx));
  });
  pi.on("session_shutdown", async (_event: unknown, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    const s = get(ctx);
    completionCheck.clear(ctx);
    if (!s) {
      if (id && isolatedSessions.delete(id)) {
        sessionPresets.delete(id);
        rebuildNext.delete(id);
        try {
          await native.clear(ctx);
        } catch {
          /* overrides die with the session */
        }
      }
      return;
    }
    // Restore every session-only native override this session applied.
    await R.clearNative(s, ctx);
    try {
      discardTranscript(s);
    } catch {
      /* unexpected filesystem failure may leave a temporary file */
    }
    // Native artifacts persist across resume.
    removeTemporaryTranscript(s);
    resetUI(ctx, s, isMainAgent(ctx));
    if (id) {
      states.delete(id);
      sessionAgents.delete(id);
      isolatedSessions.delete(id);
      sessionPresets.delete(id);
      rebuildNext.delete(id);
    }
  });
  // The user enables this per session; the check is the only model-facing
  // effect, and only after an explicit confirmation of the exact argv.
  pi.on("session_stop", async (event: SessionStopEvent, ctx) => {
    const exec = typeof pi.exec === "function" ? pi.exec : undefined;
    return completionCheck.onStop(event, ctx, exec);
  });
  function fileStat(path: string): { size: number; mtimeMs: number } | null {
    try {
      const stat = lstatSync(path);
      return stat.isFile() && !stat.isSymbolicLink() ? { size: stat.size, mtimeMs: stat.mtimeMs } : null;
    } catch {
      return null;
    }
  }
  return {
    scopedRows,
    sessionSnapshot,
    restoreProfile,
    isolateSession,
    activateSession,
    newState,
    removeTemporaryTranscript,
    retarget,
    rebuildNext,
    rebuiltPrompt,
    observeCleanupOpportunity,
    clearTransient,
    fileStat,
  };
}
