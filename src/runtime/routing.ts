import {
  describeTargetPreset,
  configForTarget,
  exactConfigTarget,
  configuredTargetIds,
  resolveReminderSettings,
  sessionPreset,
  resolvedPresetPreferences,
  agentScopeWithLiveOverride,
  modelRulesWithLiveOverride,
  forcedSessionPreset,
  customPresetsFromPreferences,
} from "../settings.ts";
import type { ResolvedReminderSettings, AgentScope, NativePreferences, ModelRule, PresetTarget } from "../settings.ts";
import {
  createFreehandReminderState,
  claimFreehandReminders,
  freehandProgressReminderText,
  freehandContextReminderText,
} from "../reminders.ts";
import type { FreehandReminderState, FreehandContextReminderDetails } from "../reminders.ts";
import { observePulse, reclaimableSummary, cleanupEconomicsOf } from "../resources.ts";
import type { PulseObservation } from "../resources.ts";
import { uiAvailable } from "../compat.ts";
import { TOOL, modelKey, finite } from "../common.ts";
import type { State } from "../common.ts";
import { adaptiveCleanupAlertKey, cacheIsCold, cleanupSizeBucket } from "../context-economics.ts";
import type { CleanupEconomics } from "../context-economics.ts";
import type { AgentContext, BaseRuntime, FileRuntime, HookCtx } from "./context.ts";
import type { createUsageEdits } from "./edits.ts";
import type { createMode } from "./mode.ts";

type RoutingDeps = BaseRuntime &
  Pick<ReturnType<typeof createUsageEdits>, "contextReading"> &
  Pick<ReturnType<typeof createMode>, "promptRouting">;

export type ReminderPlan = {
  effective: ResolvedReminderSettings;
  contextMode: ResolvedReminderSettings["contextReminders"];
};
export function createRouting(R: RoutingDeps) {
  const pi = R.pi;
  const options = R.options;
  const isMainAgent = R.isMainAgent;
  const sessionPresets = R.sessionPresets;
  const rt = R.rt;
  function agentScopeText(prefs?: NativePreferences): string {
    if (R.liveAgentScope) return R.liveAgentScope;
    const configured = prefs?.agents;
    return typeof configured === "string" ? configured : "main";
  }
  function effectiveAgentScope(prefs?: NativePreferences, custom = customPresetsFromPreferences(prefs)): AgentScope {
    // A process override can refer to a preset defined only in another project.
    return agentScopeWithLiveOverride(R.liveAgentScope, prefs, custom);
  }
  function effectiveModelRules(prefs?: NativePreferences, custom = customPresetsFromPreferences(prefs)): ModelRule[] {
    return modelRulesWithLiveOverride(R.liveModelRules, prefs, custom);
  }
  const modelRulesLabel = (rules: ModelRule[]) =>
    rules.map((rule) => `${rule.pattern}=${rule.preset}`).join(",") || "none";
  // The preset this session should run with its current agent and model.
  function targetPreset(ctx: HookCtx, prefs?: NativePreferences): PresetTarget {
    const forced = sessionPresets.get(ctx?.sessionManager?.getSessionId?.() ?? "");
    const custom = customPresetsFromPreferences(prefs);
    const forcedTarget = forcedSessionPreset(forced, custom);
    if (forcedTarget) return forcedTarget;
    // Model config beats role config when both match; the host lists matched roles agent-first.
    const matchedRoles = options.host?.matchedRoles?.(ctx, configuredTargetIds(prefs ?? {}, "role")) ?? [];
    const exact = exactConfigTarget(prefs ?? {}, modelKey(ctx), matchedRoles);
    if (exact) return exact;
    const rules = effectiveModelRules(prefs, custom);
    const roles = rules.some((rule) => rule.pattern.startsWith("@"))
      ? options.host?.presetRoles?.(ctx, rules)
      : undefined;
    return sessionPreset(effectiveAgentScope(prefs, custom), rules, ctx?.agent, modelKey(ctx), roles);
  }
  function setActivePreset(s: State, target: PresetTarget) {
    s.preset = target.preset;
    s.presetSource = target.source;
    s.presetRule = target.rule;
    s.presetLabel = undefined;
    // Exact configs store a snapshot, not a preset name. Match the settings badge
    // once per routing change rather than parsing the preset library every turn.
    if (target.rule && (target.source === "model-config" || target.source === "role-config")) {
      const prefs = s.nativeSettings?.preferences ?? {};
      const config = configForTarget(prefs, target);
      s.presetLabel = describeTargetPreset(prefs, config, true);
    }
  }
  // Native preferences with the session's resolved preset in place of the global one.
  function presetPreferences(s: State): NativePreferences {
    const prefs = s.nativeSettings?.preferences ?? {};
    return resolvedPresetPreferences(prefs, {
      preset: s.preset ?? "stock",
      source: s.presetSource ?? "default",
      rule: s.presetRule,
    });
  }
  const telemetryMode = (s: State): "ui" | "auto" | "adaptive" | "manual" | "meter" =>
    s.meter
      ? "meter"
      : s.uiPrefs?.uiTelemetry
        ? "ui"
        : s.autoTelemetry
          ? "auto"
          : s.uiPrefs?.adaptiveTelemetry
            ? "adaptive"
            : "manual";
  // The active-session snapshot explainConfiguration reports on.
  function explainActive(s: State) {
    return {
      profile: s.profile,
      promptMode: s.promptMode,
      contextAccess: s.contextAccess ?? "tool",
      compactionMode: s.compactionMode ?? "native",
      telemetry: telemetryMode(s),
      editTiming: s.editTiming ?? "immediate",
      editsPaused: !!s.editsPaused,
      promptRouting: R.promptRouting(s),
    };
  }
  // Same cadence for tool-result meters and the post-final-reply delivery.
  const meterDue = (s: State, r: FileRuntime, turn: number): boolean => {
    const interval = Math.max(1, s.uiPrefs?.telemetryInterval ?? 1);
    return (
      r.lastMeterTurnIndex === undefined ||
      r.lastMeterRun !== r.meterRun ||
      turn - r.lastMeterTurnIndex >= interval ||
      turn < r.lastMeterTurnIndex
    );
  };
  // A reply that calls no tool produces no tool_result, so its meter is held
  // for the next prompt instead of being appended after the turn.
  const hasToolCalls = (message: unknown): boolean => {
    if (!message || typeof message !== "object" || !("content" in message)) return false;
    const content = message.content;
    return (
      Array.isArray(content) &&
      content.some(
        (part: unknown) =>
          !!part &&
          typeof part === "object" &&
          "type" in part &&
          (part.type === "toolCall" || part.type === "tool_use" || part.type === "functionCall"),
      )
    );
  };
  const reminderState = (s: State): FreehandReminderState => {
    const r = rt(s);
    return (r.reminder ??= createFreehandReminderState(Date.now()));
  };
  const reminderSettingsFor = (s: State): ResolvedReminderSettings =>
    (rt(s).reminderSettings ??= resolveReminderSettings(presetPreferences(s)));
  // Cache warmth for cleanup economics: a pending model switch, or no request on this
  // model within five minutes. The same rule that governs transcript edit timing.
  const cacheColdNow = (ctx: (AgentContext & { model?: HookCtx["model"] }) | undefined, s: State): boolean => {
    const r = rt(s);
    return (
      !!s.coldCachePending ||
      cacheIsCold({
        model: modelKey(ctx) ?? null,
        lastModel: r.lastRequestModel ?? null,
        lastRequestAt: r.lastRequestAt,
        now: Date.now(),
        warmWindowMs: s.ompCacheWarmWindowMs,
      })
    );
  };
  function invocationStyleOf(s: State): "tool" | "command" {
    return s.ompToolsCommands === true &&
      R.registeredLoadMode === "discoverable" &&
      pi.getActiveTools().includes("bash")
      ? "command"
      : "tool";
  }
  const pulseOptions = (ctx: (AgentContext & { model?: HookCtx["model"] }) | undefined, s: State) => ({
    coldCache: !!s.coldCachePending,
    cacheCold: cacheColdNow(ctx, s),
  });
  // Economic reason and size class: the key changes when the cleanup changes kind or its size doubles.
  const adaptiveAlertKeyOf = (obs: PulseObservation): string =>
    `${obs.alert.reason}:${cleanupSizeBucket(obs.rec.reclaimableTokens)}`;
  function economicsReport(e: CleanupEconomics) {
    return {
      removedTokens: e.removedTokens,
      tailTokens: e.tailTokens,
      carryPerRequest: e.carryPerRequest,
      rebuildOnce: e.rebuildOnce,
      breakEvenRequests: Number.isFinite(e.breakEvenRequests) ? e.breakEvenRequests : null,
      expectedRemainingRequests: e.expectedRemainingRequests,
      requestsSoFar: e.requestsSoFar,
      cold: e.cold,
      pressure: e.pressure,
      pays: e.pays,
      reason: e.reason,
      priceSource: e.priceSource,
      scope:
        "UTF-8/4 token estimates. carryPerRequest and rebuildOnce are catalog $ when priceSource is model, relative units otherwise. breakEvenRequests null means savings never repay the rebuild. Not billing.",
    };
  }
  // Inspect's cleanup view: the candidates plus the economics the reminder and pulse judge.
  async function reclaimableReport(ctx: HookCtx, s: State, edits: Map<string, string>) {
    const rec = reclaimableSummary(s, edits, { tail: true });
    const { pressure } = await R.contextReading(ctx);
    const economics = cleanupEconomicsOf(ctx, s, rec, { cold: cacheColdNow(ctx, s), pressure });
    return { ...rec, economics: economics ? economicsReport(economics) : null };
  }
  function reminderPlan(ctx: AgentContext, s: State): ReminderPlan | undefined {
    const settings = reminderSettingsFor(s);
    const main = isMainAgent(ctx);
    const progressOn = settings.progressUpdates === "on" && main && uiAvailable(ctx);
    const contextMode =
      settings.contextReminders !== "off" && main && !s.editsPaused ? settings.contextReminders : "off";
    if (!progressOn && contextMode === "off") return undefined;
    return {
      effective: { ...settings, progressUpdates: progressOn ? "on" : "off", contextReminders: contextMode },
      contextMode,
    };
  }
  async function claimReminders(
    ctx: AgentContext & { getContextUsage?: () => unknown },
    s: State,
    hasActionableCleanupHint: boolean,
    batchKey: string,
    observation: PulseObservation | undefined,
    plan: ReminderPlan | undefined,
  ): Promise<string | undefined> {
    if (!plan) return undefined;
    const { effective, contextMode } = plan;
    let adaptiveAlertKey: string | null = null;
    let details: FreehandContextReminderDetails | undefined;
    const invocationStyle = invocationStyleOf(s);
    if (contextMode === "adaptive") {
      const obs = observation ?? (await observePulse(ctx, s, pulseOptions(ctx, s)));
      const contextWindow = finite(obs.context?.contextWindow);
      // Adaptive reminders need a large cleanup that pays now (see context-economics.ts).
      adaptiveAlertKey = adaptiveCleanupAlertKey(obs.economics, contextWindow);
      details = { economics: obs.economics, contextTokens: finite(obs.context?.tokens), contextWindow };
    }
    const claim = claimFreehandReminders(reminderState(s), effective, {
      nowMs: Date.now(),
      batchKey,
      adaptiveAlertKey,
      hasActionableCleanupHint,
    });
    if (!claim) return undefined;
    const texts: string[] = [];
    if (claim.progress) texts.push(freehandProgressReminderText());
    if (claim.context)
      texts.push(
        freehandContextReminderText(
          contextMode === "adaptive" ? "adaptive" : "periodic",
          s.contextAccess,
          pi.getActiveTools().includes(TOOL),
          { ...(details ?? {}), invocationStyle },
        ),
      );
    return texts.length ? texts.join("\n") : undefined;
  }
  return {
    agentScopeText,
    effectiveAgentScope,
    effectiveModelRules,
    modelRulesLabel,
    targetPreset,
    setActivePreset,
    presetPreferences,
    telemetryMode,
    explainActive,
    meterDue,
    hasToolCalls,
    reminderState,
    reminderSettingsFor,
    cacheColdNow,
    invocationStyleOf,
    pulseOptions,
    adaptiveAlertKeyOf,
    economicsReport,
    reclaimableReport,
    reminderPlan,
    claimReminders,
  };
}
