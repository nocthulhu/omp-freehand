import { lstatSync, unlinkSync, rmSync } from "node:fs";
import { dirname, basename } from "node:path";

import {
  readNativeSettings,
  effectiveUi,
  loadMode,
  resolvePreferences,
  resolveReminderSettings,
  VERSION,
} from "../settings.ts";
import type { PresetTarget, SettingsSnapshot } from "../settings.ts";
import { resetFreehandReminderState } from "../reminders.ts";
import { reclaimableSummary } from "../resources.ts";
import { uiAvailable } from "../compat.ts";
import { clearUI, notifyUI, refreshStatus, resetUI } from "../ui.ts";
import { formatUpdateNotification } from "../update-check.ts";
import { TOOL, isRestricted, modelKey } from "../common.ts";
import type { Profile, State } from "../common.ts";
import { discardTranscript } from "../context.ts";
import type { SessionStopEvent } from "../completion-check.ts";
import type { BaseRuntime, HookCtx } from "./context.ts";
import type { createRouting } from "./routing.ts";
import type { createMode } from "./mode.ts";
import type { createUsageEdits } from "./edits.ts";
import type { ToolProfile } from "./profile.ts";
import type { createContextTool } from "./tool.ts";
import type { createTransactions } from "./transactions.ts";

type LifecycleDeps = BaseRuntime &
  Pick<ReturnType<typeof createRouting>, "targetPreset" | "setActivePreset" | "presetPreferences" | "reminderState"> &
  Pick<ReturnType<typeof createMode>, "applyMode" | "syncNative" | "clearNative"> &
  Pick<ReturnType<typeof createUsageEdits>, "readOmpNotes" | "syncOmpSettings"> &
  Pick<ToolProfile, "apply" | "syncBaseline"> &
  Pick<ReturnType<typeof createContextTool>, "register"> &
  Pick<ReturnType<typeof createTransactions>, "reviewRecoveredTransaction" | "refreshRawAfterCompaction">;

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
  // Most recently activated Freehand state per agent, so a session switch to
  // an unseen destination can restore the native tool baseline that the
  // outgoing session last synced (see the session_switch handler below).
  const lastActivated = new Map<string, State>();
  function agentKey(ctx: HookCtx): string {
    const agent = ctx?.agent;
    const name = agent?.kind === "sub" && typeof agent.name === "string" ? agent.name.trim().toLowerCase() : undefined;
    return `${agent?.kind ?? ""}:${name ?? ""}`;
  }
  // Session grants never come from saved preferences.
  async function applyPreferences(s: State, ctx: HookCtx) {
    const pref = R.presetPreferences(s);
    const selected = resolvePreferences(pref);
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
    s.memoryMode = selected.memoryMode as State["memoryMode"];
    s.promptMode = selected.promptMode as State["promptMode"];
    s.skillMode = selected.skillMode as State["skillMode"];
    s.mcpMode = selected.mcpMode as State["mcpMode"];
    if (s.mcpMode !== "lazy" && s.mcpMode !== "strict") s.lazyMcpEnabled = undefined;
    s.autoTelemetry = selected.autoTelemetry;
    if (s.uiPrefs.uiTelemetry) s.autoTelemetry = false;
    R.applyMode(s, selected);
    rt(s).reminderSettings = resolveReminderSettings(pref);
    resetFreehandReminderState(R.reminderState(s), "all", Date.now());
    rt(s).reminderBatch = undefined;
    // Apply session-only native overrides before the profile's setActiveTools
    // triggers a base-prompt rebuild, so skill/compaction policy is in force.
    const requestedProfile = selected.profile as Profile;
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
    s.customTools = undefined;
    if (targetProfile === "off") s.effortGrant = undefined;
    await R.syncOmpSettings(s, ctx);
    try {
      await R.apply(s, targetProfile);
    } catch (e) {
      s.memoryMode = "native";
      s.promptMode = "normal";
      s.skillMode = "native";
      s.mcpMode = "native";
      s.lazyMcpEnabled = undefined;
      s.autoTelemetry = false;
      notifyUI(ctx, `Freehand settings could not be applied; falling back to context-only: ${String(e)}`, "warning");
      await R.syncNative(s, ctx, "context");
      await R.apply(s, "context");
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
    lastActivated.delete(agentKey(ctx));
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
    try {
      R.register(loadMode(s.nativeSettings?.preferences ?? {}));
    } catch (e) {
      states.delete(id);
      sessionAgents.delete(id);
      if (isMainAgent(ctx)) notifyUI(ctx, `Freehand startup refused: ${String(e)}`, "warning");
      return false;
    }
    await applyPreferences(s, ctx);
    R.reviewRecoveredTransaction(s, ctx);
    lastActivated.set(agentKey(ctx), s);
    return true;
  }
  function newState(): State {
    const original = pi.getActiveTools().filter((t) => t !== TOOL);
    return {
      memoryMode: "native",
      mcpMode: "native",
      promptMode: "normal",
      skillMode: "native",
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
  // Start Freehand for the session ctx now points at, or isolate it when its
  // target preset is stock. Used by session_start and by session_switch for
  // destinations OMP never gave a session_start (unseen ids only).
  async function initializeSession(ctx: HookCtx) {
    const agent = ctx?.agent;
    if (agent?.kind !== "main" && agent?.kind !== "sub") return;
    const id = ctx.sessionManager.getSessionId();
    if (!id) return;
    if (states.has(id)) return;
    const s = newState();
    s.nativeSettings = await readNativeSettings(ctx.cwd, options.readSettings, options.host);
    s.uiPrefs = effectiveUi(s.nativeSettings.preferences);
    await options.host?.prepareAgentRoles?.(ctx);
    const target = R.targetPreset(ctx, s.nativeSettings.preferences);
    if (target.preset === "stock") return isolateSession(ctx, id, s.nativeSettings, target);
    R.setActivePreset(s, target);
    if (isMainAgent(ctx) && s.nativeSettings.ignored.length)
      notifyUI(
        ctx,
        `Freehand: invalid native preferences ignored (${s.nativeSettings.ignored.join(", ")}); /freehand doctor`,
        "warning",
      );
    if (!(await activateSession(ctx, id, s))) return;
    refreshStatus(ctx, s, modelKey(ctx), isMainAgent(ctx));
    if (isMainAgent(ctx) && !s.uiPrefs?.quietStartup)
      notifyUI(ctx, `Freehand ${VERSION}: ${s.profile}; effort=${s.effortGrant?.ceiling ?? "off"}. /freehand`, "info");
    if (
      isMainAgent(ctx) &&
      uiAvailable(ctx) &&
      s.profile !== "off" &&
      s.uiPrefs?.updateCheck !== false &&
      options.checkUpdate &&
      !R.updateCheckTriggered
    ) {
      R.updateCheckTriggered = true;
      void options
        .checkUpdate({ currentVersion: VERSION })
        .then((result) => {
          if (result.status === "update-available" && !result.suppressed) {
            notifyUI(ctx, formatUpdateNotification(result), "info");
          }
        })
        .catch(() => {
          /* background update check is strictly best-effort */
        });
    }
  }
  pi.on("session_start", async (_event: unknown, ctx) => {
    await initializeSession(ctx);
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
    await applyPreferences(s, ctx);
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
  // A retry fallback swaps the model mid-run and OMP fires no before_agent_start for it.
  // Re-resolve now so the new model's exact config (or else the session's role) drives the
  // remaining requests; the base prompt follows at the next prompt, as OMP keeps its own
  // prompt across fallback hops.
  pi.on("retry_fallback_applied", async (_event: unknown, ctx) => {
    const id = ctx?.sessionManager?.getSessionId?.();
    if (id && (await retarget(ctx, false, true))) rebuildNext.add(id);
  });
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
      s.lazyMcpEnabled = undefined;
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
  pi.on("session_switch", async (_event: unknown, ctx) => {
    completionCheck.clear(ctx);
    clearTransient(ctx);
    // OMP 19.6.1 emits session_switch (reason new/resume/fork) only after the
    // session manager already points at the destination, and emits no
    // session_start for it (AgentSession.newSession/switchSession/fork), so
    // /new and resuming a never-started session would otherwise run with no
    // Freehand state at all. Start an unseen destination exactly as
    // session_start would; seen destinations keep the clearTransient
    // semantics above and are not re-initialized.
    const agent = ctx?.agent;
    if (agent?.kind !== "main" && agent?.kind !== "sub") return;
    const id = ctx.sessionManager.getSessionId();
    if (!id || states.has(id) || isolatedSessions.has(id)) return;
    const prev = lastActivated.get(agentKey(ctx));
    if (prev) {
      // The active selection still holds the outgoing session's applied
      // profile. Restore its synced native baseline first so newState()
      // captures the full baseline instead of the previous profile's trim
      // (and a stock destination is left with the untrimmed selection).
      const baseline = R.syncBaseline(prev);
      const active = pi.getActiveTools();
      if (baseline.length !== active.length || baseline.some((t, i) => t !== active[i]))
        await pi.setActiveTools(baseline);
    }
    await initializeSession(ctx);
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
    // The branch already contains the compaction entry. Refresh the editor’s
    // context now rather than waiting for the next model request.
    R.refreshRawAfterCompaction(s, ctx);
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
      if (lastActivated.get(agentKey(ctx)) === s) lastActivated.delete(agentKey(ctx));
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
    applyPreferences,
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
