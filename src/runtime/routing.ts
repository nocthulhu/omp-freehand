import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { lstatSync, unlinkSync, rmSync } from "node:fs";
import { join, isAbsolute, dirname, basename } from "node:path";

import { RULE_PRESETS, PRESET_OVERRIDE_KEYS, describeTargetPreset, configForTarget, exactConfigTarget, configuredTargetIds, hasExplicitGlobalSettings, readNativeSettings, writeNativeSetting, effectiveUi, loadMode, mergePreferences, resolveModeSettings, resolveReminderSettings, parseAgentScope, parseModelRules, parseCustomPresets, formatAgentScope, sessionPreset, resolvedPresetPreferences, routingWarnings, settingsConflictKeys, VERSION, isLegacyPreset } from "../settings.ts";
import type { NativeSettingWriter, ResolvedModeSettings, ResolvedReminderSettings, PluginSettingsApi, AgentScope, NativePreferences, SettingsSnapshot, RulePreset, ModelRule, PresetTarget, RoutingInventory, CustomPresetMap } from "../settings.ts";
import { createFreehandReminderState, resetFreehandReminderState, observeFreehandAssistantMessage, claimFreehandReminders, freehandProgressReminderText, freehandContextReminderText } from "../reminders.ts";
import type { FreehandReminderState, FreehandContextReminderDetails } from "../reminders.ts";
import { usageFrom, resourceLedger, treeResources, footer, observePulse, reclaimableSummary, shouldAlertPulse, meterLine, meterDetails, measureContextEdit, latestRecordedRequest, cleanupEconomicsOf, rememberContextSource } from "../resources.ts";
import { resolveProfilePath, uiAvailable, compatibility } from "../compat.ts";
import type { ContextEditMeasurement, RecordedRequest, PulseObservation } from "../resources.ts";
import { prepareCached } from "../perf.ts";
import { safeText, updateStatus, clearUI, updateUiPulse, choose, chooseSettingsPage, choosePresetByGoal, managePresets, manageTargetConfigs, editNativeSettings, formatNativeSettingsReview, inactiveSettingNotes, confirmUI, controlCenter, notifyUI, finishWorkspaceDraft, workspacePresetAction } from "../ui.ts";
import type { NativeSettingChange, SettingsPage, PresetManagerResult } from "../ui.ts";
import { openSettingsWorkspace } from "../settings-workspace.ts";
import type { WorkspaceAction, WorkspaceActionOptions, WorkspaceTab } from "../settings-workspace.ts";
import { explainConfiguration } from "../guidance.ts";
import { TOOL, ENTRY, KEEP, OMP_COORDINATION_TOOLS, OMP_CHECKPOINT_TOOLS, MEMORY_TOOLS, isRestricted, validateCustomTools, BATCH_ENTRY, EFFORTS, isEffort, modelKey, effortChoices, readProfile, saveProfile, sampleTurn, liveReport, breakdown, finite } from "../common.ts";
import type { Profile, Edit, Result, PromptMode, Effort, AssistantRow, State, SavedProfile } from "../common.ts";
import { isResult, textOf, searchRecordedText, textOnly, readEdits, scanContextBranch, digest, markerFor, ASSISTANT_ID, assistantIdentity, assistantBlocks, recordedAssistants, assistantAllowed, assistantCandidates, replayBytes, assistantInspect, eligible, archivedResults, historySearch, outputDiscovery, cacheAwareness, contextGroups, discardTranscript, exportTranscript, prepareTranscriptEdits } from "../context.ts";
import { buildTranscript, writeTranscriptFile, readStructural, applyStructural, adoptTranscript, cacheEditDecision, emptyStructural, prepareTranscriptEdit, prepareTranscriptRange } from "../transcript.ts";
import { adaptiveCleanupAlertKey, cacheIsCold, cleanupSizeBucket, countRecordedRequests, formatTokenCount, textTokens } from "../context-economics.ts";
import type { CleanupEconomics } from "../context-economics.ts";
import type { TranscriptBuildCache, TranscriptDoc, AdoptResult } from "../transcript.ts";
import { stageTranscriptTransaction, settleTranscriptTransaction, transcriptRecovery, rollbackTranscriptTransaction } from "../transcript-journal.ts";
import { createCompletionCheck, parseCompletionCommand } from "../completion-check.ts";
import { operationHelp, modelDiscovery } from "../capabilities.ts";
import { stripProjectContext, prepareCatalog, prepareSelectedTactics, buildDescriptivePrompt, writeDescriptiveTemplate, DESCRIPTIVE_TEMPLATE_FILENAME } from "../prompt.ts";
import type { DescriptiveReport } from "../prompt.ts";
import { readInterventionSettings } from "../interventions.ts";
import { SETTING_DOCS } from "../setting-docs.ts";
import type { DocumentedSetting, SettingDoc } from "../setting-docs.ts";
import { createNativeAdapter, sessionFileName } from "../native.ts";
import type { NativeAdapter, NativeContext, PromptTemplateBinding } from "../native.ts";
import type { Runtime, FileRuntime, AgentContext } from "./context.ts";

export function createRouting(R: Runtime) {
  const pi = R.pi;
  const options = R.options;
  const isMainAgent = R.isMainAgent;
  const get = R.get;
  const sessionPresets = R.sessionPresets;
  const rt = R.rt;
  const contextReading = (...a: unknown[]) => R.contextReading(...a);
  const reply = (...a: unknown[]) => R.reply(...a);
  function customPresets(prefs?:NativePreferences) {
    const parsed=parseCustomPresets(prefs?.customPresets??"");
    return "error" in parsed?new Map():parsed;
  }
  function agentScopeText(prefs?:NativePreferences):string {
    if(R.liveAgentScope) return R.liveAgentScope;
    const configured = prefs?.agents;
    return typeof configured === "string" ? configured : "main";
  }
  function effectiveAgentScope(prefs?:NativePreferences,custom=customPresets(prefs)):AgentScope {
    const parsed=parseAgentScope(agentScopeText(prefs),custom);
    if(!("error" in parsed))return parsed;
    // A process override can refer to a preset defined only in another project.
    const saved=parseAgentScope(prefs?.agents??"main",custom);
    return "error" in saved?{main:true,all:false,names:[],presets:{}}:saved;
  }
  function effectiveModelRules(prefs?:NativePreferences,custom=customPresets(prefs)):ModelRule[] {
    const parsed=parseModelRules(R.liveModelRules??prefs?.models??"",custom);
    if(!("error" in parsed))return parsed;
    const saved=parseModelRules(prefs?.models??"",custom);
    return "error" in saved?[]:saved;
  }
  const agentScopeLabel = formatAgentScope;
  const modelRulesLabel = (rules:ModelRule[]) => rules.map(rule=>`${rule.pattern}=${rule.preset}`).join(",") || "none";
  // The preset this session should run with its current agent and model.
  function targetPreset(ctx:any,prefs?:NativePreferences):PresetTarget {
    const forced=sessionPresets.get(ctx?.sessionManager?.getSessionId?.());
    const custom=customPresets(prefs);
    if(forced&&(isLegacyPreset(forced)||(RULE_PRESETS as readonly string[]).includes(forced)||custom.has(forced)))return {preset:forced,source:"session"};
    // Model config beats role config when both match; the host lists matched roles agent-first.
    const matchedRoles=options.host?.matchedRoles?.(ctx,configuredTargetIds(prefs??{},"role"))??[];
    const exact=exactConfigTarget(prefs??{},modelKey(ctx),matchedRoles);
    if(exact)return exact;
    const rules=effectiveModelRules(prefs,custom);
    const roles=rules.some(rule=>rule.pattern.startsWith("@"))?options.host?.presetRoles?.(ctx,rules):undefined;
    const resolved=sessionPreset(effectiveAgentScope(prefs,custom),rules,ctx?.agent,modelKey(ctx),prefs?.preset,roles);
    // Option A: an unassigned session with no saved feature settings runs pure stock OMP.
    if(options.nativeSettings===true&&resolved.source==="global"&&resolved.preset==="inherit"&&!hasExplicitGlobalSettings(prefs??{}))return {preset:"stock",source:"global"};
    return resolved;
  }
  function setActivePreset(s:State,target:PresetTarget) {
    s.preset=target.preset;s.presetSource=target.source;s.presetRule=target.rule;
    s.presetLabel=undefined;
    // Exact configs store a snapshot, not a preset name. Match the settings badge
    // once per routing change rather than parsing the preset library every turn.
    if(target.rule&&(target.source==="model-config"||target.source==="role-config")){
      const prefs=s.nativeSettings?.preferences??{};
      const config=configForTarget(prefs,target);
      s.presetLabel=describeTargetPreset(prefs,config,true);
    }
  }
  // Native preferences with the session's resolved preset in place of the global one.
  function presetPreferences(s:State):NativePreferences {
    const prefs=s.nativeSettings?.preferences??{};
    return resolvedPresetPreferences(prefs,{preset:s.preset??"inherit",source:s.presetSource??"global",rule:s.presetRule});
  }
  const refreshStatus = (ctx:AgentContext|undefined,s:State) => { if(isMainAgent(ctx)) updateStatus(ctx,s,modelKey(ctx)); };
  const refreshPulse = async (ctx:AgentContext|undefined,s:State) => { if(isMainAgent(ctx)) await updateUiPulse(ctx,s,()=>footer(ctx,s,pulseOptions(ctx,s))); };
  const resetUI = (ctx:AgentContext|undefined,s?:State) => { if(isMainAgent(ctx)) clearUI(ctx,s); else if(s){s.uiStatusKnown=false;s.lastUiPulse=undefined;} };
  const telemetryMode = (s: State): "ui" | "auto" | "adaptive" | "manual" | "meter" => s.meter ? "meter" : s.uiPrefs?.uiTelemetry ? "ui" : s.autoTelemetry ? "auto" : s.uiPrefs?.adaptiveTelemetry ? "adaptive" : "manual";
  // Same cadence for tool-result meters and the post-final-reply delivery.
  const meterDue=(s:State,r:FileRuntime,turn:number):boolean=>{
    const interval=Math.max(1,s.uiPrefs?.telemetryInterval??1);
    return r.lastMeterTurnIndex===undefined||r.lastMeterRun!==r.meterRun||turn-r.lastMeterTurnIndex>=interval||turn<r.lastMeterTurnIndex;
  };
  // A reply that calls no tool produces no tool_result, so its meter is held
  // for the next prompt instead of being appended after the turn.
  const hasToolCalls=(message:unknown):boolean=>{
    if(!message||typeof message!=="object"||!("content" in message))return false;
    const content=message.content;
    return Array.isArray(content)&&content.some((part:any)=>part?.type==="toolCall"||part?.type==="tool_use"||part?.type==="functionCall");
  };
  const reminderState = (s: State): FreehandReminderState => { const r = rt(s); return r.reminder ??= createFreehandReminderState(Date.now()); };
  const reminderSettingsFor = (s: State): ResolvedReminderSettings => rt(s).reminderSettings ??= resolveReminderSettings(presetPreferences(s));
  type ReminderPlan = { effective: ResolvedReminderSettings; contextMode: ResolvedReminderSettings["contextReminders"] };
  // Cache warmth for cleanup economics: a pending model switch, or no request on this
  // model within five minutes. The same rule that governs transcript edit timing.
  const cacheColdNow = (ctx: any, s: State): boolean => {
    const r = rt(s);
    return !!s.coldCachePending || cacheIsCold({ model: modelKey(ctx) ?? null, lastModel: r.lastRequestModel ?? null, lastRequestAt: r.lastRequestAt, now: Date.now() });
  };
  const pulseOptions = (ctx: any, s: State) => ({ coldCache: !!s.coldCachePending, cacheCold: cacheColdNow(ctx, s) });
  // Economic reason and size class: the key changes when the cleanup changes kind or its size doubles.
  const adaptiveAlertKeyOf = (obs: PulseObservation): string => `${obs.alert.reason}:${cleanupSizeBucket(obs.rec.reclaimableTokens)}`;
  function economicsReport(e: CleanupEconomics) {
    return {
      removedTokens: e.removedTokens, tailTokens: e.tailTokens, carryPerRequest: e.carryPerRequest, rebuildOnce: e.rebuildOnce,
      breakEvenRequests: Number.isFinite(e.breakEvenRequests) ? e.breakEvenRequests : null,
      expectedRemainingRequests: e.expectedRemainingRequests, requestsSoFar: e.requestsSoFar, cold: e.cold, pressure: e.pressure,
      pays: e.pays, reason: e.reason, priceSource: e.priceSource,
      scope: "UTF-8/4 token estimates. carryPerRequest and rebuildOnce are catalog $ when priceSource is model, relative units otherwise. breakEvenRequests null means savings never repay the rebuild. Not billing.",
    };
  }
  // Inspect's cleanup view: the candidates plus the economics the reminder and pulse judge.
  async function reclaimableReport(ctx: any, s: State, edits: Map<string, string>) {
    const rec = reclaimableSummary(s, edits, { tail: true });
    const { pressure } = await contextReading(ctx);
    const economics = cleanupEconomicsOf(ctx, s, rec, { cold: cacheColdNow(ctx, s), pressure });
    return { ...rec, economics: economics ? economicsReport(economics) : null };
  }
  function reminderPlan(ctx: AgentContext, s: State): ReminderPlan | undefined {
    const settings = reminderSettingsFor(s);
    const main = isMainAgent(ctx);
    const progressOn = settings.progressUpdates === "on" && main && uiAvailable(ctx);
    const contextMode = settings.contextReminders !== "off" && main && !s.editsPaused ? settings.contextReminders : "off";
    if (!progressOn && contextMode === "off") return undefined;
    return { effective: { ...settings, progressUpdates: progressOn ? "on" : "off", contextReminders: contextMode }, contextMode };
  }
  async function claimReminders(ctx: AgentContext & { getContextUsage?: () => unknown }, s: State, hasActionableCleanupHint: boolean, batchKey: string, observation: PulseObservation | undefined, plan: ReminderPlan | undefined): Promise<string | undefined> {
    if (!plan) return undefined;
    const { effective, contextMode } = plan;
    let adaptiveAlertKey: string | null = null;
    let details: FreehandContextReminderDetails | undefined;
    if (contextMode === "adaptive") {
      const obs = observation ?? await observePulse(ctx, s, pulseOptions(ctx, s));
      const contextWindow = finite(obs.context?.contextWindow);
      // Adaptive reminders need a large cleanup that pays now (see context-economics.ts).
      adaptiveAlertKey = adaptiveCleanupAlertKey(obs.economics, contextWindow);
      details = { economics: obs.economics, contextTokens: finite(obs.context?.tokens), contextWindow };
    }
    const claim = claimFreehandReminders(reminderState(s), effective, { nowMs: Date.now(), batchKey, adaptiveAlertKey, hasActionableCleanupHint });
    if (!claim) return undefined;
    const texts: string[] = [];
    if (claim.progress) texts.push(freehandProgressReminderText());
    if (claim.context) texts.push(freehandContextReminderText(contextMode === "adaptive" ? "adaptive" : "periodic", s.contextAccess, pi.getActiveTools().includes(TOOL), details));
    return texts.length ? texts.join("\n") : undefined;
  }
  return { customPresets, agentScopeText, effectiveAgentScope, effectiveModelRules, agentScopeLabel, modelRulesLabel, targetPreset, setActivePreset, presetPreferences, refreshStatus, refreshPulse, resetUI, telemetryMode, meterDue, hasToolCalls, reminderState, reminderSettingsFor, cacheColdNow, pulseOptions, adaptiveAlertKeyOf, economicsReport, reclaimableReport, reminderPlan, claimReminders };
}
