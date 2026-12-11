import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { lstatSync, unlinkSync, rmSync } from "node:fs";
import { join, isAbsolute, dirname, basename } from "node:path";

import { RULE_PRESETS, PRESET_OVERRIDE_KEYS, describeTargetPreset, configForTarget, exactConfigTarget, configuredTargetIds, hasExplicitGlobalSettings, readNativeSettings, writeNativeSetting, effectiveUi, loadMode, mergePreferences, resolveModeSettings, resolveReminderSettings, parseAgentScope, parseModelRules, parseCustomPresets, formatAgentScope, sessionPreset, resolvedPresetPreferences, routingWarnings, settingsConflictKeys, VERSION, isLegacyPreset } from "./settings.ts";
import type { NativeSettingWriter, ResolvedModeSettings, ResolvedReminderSettings, PluginSettingsApi, AgentScope, NativePreferences, SettingsSnapshot, RulePreset, ModelRule, PresetTarget, RoutingInventory, CustomPresetMap } from "./settings.ts";
import { createFreehandReminderState, resetFreehandReminderState, observeFreehandAssistantMessage, claimFreehandReminders, freehandProgressReminderText, freehandContextReminderText } from "./reminders.ts";
import type { FreehandReminderState, FreehandContextReminderDetails } from "./reminders.ts";
import { usageFrom, resourceLedger, treeResources, footer, observePulse, reclaimableSummary, shouldAlertPulse, meterLine, meterDetails, measureContextEdit, latestRecordedRequest, cleanupEconomicsOf, rememberContextSource } from "./resources.ts";
import { resolveProfilePath, uiAvailable, compatibility } from "./compat.ts";
import type { ContextEditMeasurement, RecordedRequest, PulseObservation } from "./resources.ts";
import { prepareCached } from "./perf.ts";
import { safeText, updateStatus, clearUI, updateUiPulse, choose, chooseSettingsPage, choosePresetByGoal, managePresets, manageTargetConfigs, editNativeSettings, formatNativeSettingsReview, inactiveSettingNotes, confirmUI, controlCenter, notifyUI, finishWorkspaceDraft, workspacePresetAction } from "./ui.ts";
import type { NativeSettingChange, SettingsPage, PresetManagerResult } from "./ui.ts";
import { openSettingsWorkspace } from "./settings-workspace.ts";
import type { WorkspaceAction, WorkspaceActionOptions, WorkspaceTab } from "./settings-workspace.ts";
import { explainConfiguration } from "./guidance.ts";
import { TOOL, ENTRY, KEEP, OMP_COORDINATION_TOOLS, OMP_CHECKPOINT_TOOLS, MEMORY_TOOLS, isRestricted, validateCustomTools, BATCH_ENTRY, EFFORTS, isEffort, modelKey, effortChoices, readProfile, saveProfile, sampleTurn, liveReport, breakdown, finite } from "./common.ts";
import type { Profile, Edit, Result, PromptMode, Effort, AssistantRow, State, SavedProfile } from "./common.ts";
import { isResult, textOf, searchRecordedText, textOnly, readEdits, scanContextBranch, digest, markerFor, ASSISTANT_ID, assistantIdentity, assistantBlocks, recordedAssistants, assistantAllowed, assistantCandidates, replayBytes, assistantInspect, eligible, archivedResults, historySearch, outputDiscovery, cacheAwareness, contextGroups, discardTranscript, exportTranscript, prepareTranscriptEdits } from "./context.ts";
import { buildTranscript, writeTranscriptFile, readStructural, applyStructural, adoptTranscript, cacheEditDecision, emptyStructural, prepareTranscriptEdit, prepareTranscriptRange } from "./transcript.ts";
import { adaptiveCleanupAlertKey, cacheIsCold, cleanupSizeBucket, countRecordedRequests, formatTokenCount, textTokens } from "./context-economics.ts";
import type { CleanupEconomics } from "./context-economics.ts";
import type { TranscriptBuildCache, TranscriptDoc, AdoptResult } from "./transcript.ts";
import { stageTranscriptTransaction, settleTranscriptTransaction, transcriptRecovery, rollbackTranscriptTransaction } from "./transcript-journal.ts";
import { createCompletionCheck, parseCompletionCommand } from "./completion-check.ts";
import { operationHelp, modelDiscovery } from "./capabilities.ts";
import { stripProjectContext, prepareCatalog, prepareSelectedTactics, buildDescriptivePrompt, writeDescriptiveTemplate, DESCRIPTIVE_TEMPLATE_FILENAME } from "./prompt.ts";
import type { DescriptiveReport } from "./prompt.ts";
import { readInterventionSettings } from "./interventions.ts";
import { SETTING_DOCS } from "./setting-docs.ts";
import type { DocumentedSetting, SettingDoc } from "./setting-docs.ts";
import { createNativeAdapter, sessionFileName } from "./native.ts";
import type { NativeAdapter, NativeContext, PromptTemplateBinding } from "./native.ts";
// OMP's own APIs, passed in by the plugin entry (index.ts) through static
// imports that OMP maps to its live modules. Absent in tests and old hosts.
export type FreehandHost = PluginSettingsApi & {
  getAgentDir?: () => unknown;
  lookup?: Parameters<typeof readInterventionSettings>[1];
  findScopedSettings?: (cwd?: string) => unknown;
  presetRoles?: (ctx: any, rules:readonly ModelRule[]) => readonly string[];
  matchedRoles?: (ctx: any, roles: readonly string[]) => readonly string[];
  routingInventory?: (ctx: any, rules:readonly ModelRule[]) => Promise<RoutingInventory>;
};
let liveAgentScope:string|null=null;
let liveModelRules:string|null=null;
// Process-global raw override texts (null = following saved settings). The
// workspace reads these to show and reset the live process overrides.
const liveOverrideRaw = ():{agents:string|null;models:string|null}=>({agents:liveAgentScope,models:liveModelRules});
// All sessions in this OMP process write the same user plugin settings file.
// Serialize the read-review-write/commit critical section so two managers cannot
// interleave a stale read with a write. This is optimistic serialization, not a
// native compare-and-swap: the post-review conflict re-read is the real guard.
let settingsWriteChain:Promise<unknown>=Promise.resolve();
function withSettingsWriteLock<T>(fn:()=>Promise<T>):Promise<T>{
  const run=settingsWriteChain.then(fn,fn);
  // Keep the chain alive regardless of outcome; callers handle their own errors.
  settingsWriteChain=run.then(()=>undefined,()=>undefined);
  return run;
}
export default function freehand(pi: ExtensionAPI, options: {nativeSettings?:boolean;readSettings?:(name:string,cwd:string)=>Promise<unknown>;writeSetting?:NativeSettingWriter;resolvePath?:typeof resolveProfilePath;nativeAdapter?:()=>NativeAdapter;host?:FreehandHost} = {}) {
  if(typeof pi?.on!=="function"||typeof pi?.registerCommand!=="function"||typeof pi?.registerTool!=="function"||typeof pi?.getActiveTools!=="function"||typeof pi?.setActiveTools!=="function"||!pi.zod)return;
  let registeredLoadMode:"essential"|"discoverable"="essential";
  const z = pi.zod;
  type AgentContext = {agent?:{kind?:string;name?:string};sessionManager?:{getSessionId?():string|null}};
  const states = new Map<string, State>();
  const sessionAgents = new Map<string,{kind?:string;name?:string}>();
  // Sessions Freehand stays out of (stock preset), with the settings read at start.
  const isolatedSessions = new Map<string,{snapshot:SettingsSnapshot|undefined;target:PresetTarget;rebuild:boolean}>();
  const native = options.nativeAdapter?.() ?? createNativeAdapter();
  const completionCheck=createCompletionCheck();
  let registered = false;
  const isMainAgent = (ctx:AgentContext|undefined) => ctx?.agent?.kind === "main";
  const get = (ctx: AgentContext | undefined) => {
    const id = ctx?.sessionManager?.getSessionId?.();
    if(!id) return undefined;
    const known = sessionAgents.get(id);
    if(!known || known.kind !== ctx?.agent?.kind) return undefined;
    const name = typeof ctx?.agent?.name === "string" ? ctx.agent.name.trim().toLowerCase() : undefined;
    if(known.kind === "sub" && known.name !== name) return undefined;
    return states.get(id);
  };
  // Session-only preset chosen with /freehand preset; beats agent and model rules.
  const sessionPresets = new Map<string,string>();
  function customPresets(prefs?:NativePreferences) {
    const parsed=parseCustomPresets(prefs?.customPresets??"");
    return "error" in parsed?new Map():parsed;
  }
  function agentScopeText(prefs?:NativePreferences):string {
    if(liveAgentScope) return liveAgentScope;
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
    const parsed=parseModelRules(liveModelRules??prefs?.models??"",custom);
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
  // Per-session runtime for the Freehand transcript file and meter. Not persisted:
  // adopted edits live in the branch journal; this only tracks the last written file.
  type FileRuntime = {appliedToolEdits?:Map<string,string>;path?:string; pathKind?:"native"|"temp"; localUrl?:string|null; lastDoc?:TranscriptDoc; written?:unknown[]; status?:string|null; raw?:unknown[]; writtenStat?:{size:number;mtimeMs:number}; adoptedStat?:{size:number;mtimeMs:number}; meterCache?:{turn:number;text:string|null}; lastMeterTurnIndex?:number; lastMeterObservedTurn?:number; meterRun?:number; lastMeterRun?:number; pendingMeter?:boolean; activeTurn?:number; descriptive?:DescriptiveReport; buildCache?:TranscriptBuildCache; pendingTransaction?:{owner:string;id:string}; lastMeasurement?:ContextEditMeasurement&{transactionId?:string;source?:string;at?:number}; recoveryChecked?:boolean; deferred?:boolean; lastRequestModel?:string|null; lastRequestAt?:number; reminder?:FreehandReminderState; reminderSettings?:ResolvedReminderSettings; reminderBatch?:{key:string;result:Promise<{additionalContext:string}|undefined>}; footerActionable?:boolean};
  const runtimes = new WeakMap<State, FileRuntime>();
  const rt = (s: State): FileRuntime => { let r=runtimes.get(s); if(!r){r={};runtimes.set(s,r);} return r; };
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
  function applyMode(s: State, mode: ResolvedModeSettings) {
    s.cues=mode.cues;s.meter=mode.meter;s.contextAccess=mode.contextAccess;s.transcriptScope=mode.transcriptScope;
    s.compactionMode=mode.compactionMode;s.compactionReserve=mode.compactionReserve;s.promptProjectContext=mode.promptProjectContext;s.reminders=mode.reminders;
    s.ttsr=mode.ttsr;s.intentTracing=mode.intentTracing;s.bashOutput=mode.bashOutput;s.autoPrune=mode.autoPrune;s.meterStyle=mode.meterStyle;s.editTiming=mode.editTiming;
  }
  // Build the descriptive template before any native override write. Its model
  // pattern is the full `provider/id` OMP matches against (formatModelString),
  // lowercased and therefore the longest possible substring: one model only.
  async function preparePromptTemplate(s: State, ctx: NativeContext, profile: Profile): Promise<{template:PromptTemplateBinding|null;reason?:string}> {
    if(profile==="off")return {template:null,reason:"profile off"};
    if(s.promptMode!=="descriptive")return {template:null,reason:`promptMode=${s.promptMode}`};
    const pattern=modelKey(ctx)?.toLowerCase();
    if(!pattern)return {template:null,reason:"model identity unavailable"};
    let location;
    try {
      const sessionId=ctx.sessionManager?.getSessionId?.() ?? ctx.localProtocolOptions?.getSessionId?.() ?? "session";
      location=await native.resolveTranscript(ctx,sessionId);
    } catch(e) {return {template:null,reason:`transcript location unavailable: ${String(e)}`};}
    const dir=location.root??(isAbsolute(location.path)?dirname(location.path):null);
    if(!dir||!isAbsolute(dir))return {template:null,reason:"transcript location is not absolute"};
    const path=join(dir,location.root?sessionFileName(ctx,DESCRIPTIVE_TEMPLATE_FILENAME):DESCRIPTIVE_TEMPLATE_FILENAME);
    try {
      writeDescriptiveTemplate(path,{
        transcriptPath:s.contextAccess==="tool"?null:location.address,
        contextAccess:s.contextAccess??"tool",
        meter:!!s.meter,
        projectContext:s.promptProjectContext!==false,
        skills:s.skillMode,
        transcriptScope:s.transcriptScope,
      });
    } catch(e) {return {template:null,reason:`template write failed: ${String(e)}`};}
    return {template:{pattern,path}};
  }
  function promptRouting(s: State): string {
    if(s.promptTemplate)return `native template (${s.promptTemplate.pattern})`;
    return `per-turn replacement${s.promptTemplateReason?` (${s.promptTemplateReason})`:""}`;
  }
  // Reconcile the plugin's session-only native overrides with the current
  // state. Failures are recorded for status/doctor and never thrown into a hook.
  async function syncNative(s: State, ctx: NativeContext, profile = s.profile) {
    const prepared=await preparePromptTemplate(s,ctx,profile);
    try {
      const state = {
        profile,
        compactionMode: s.compactionMode ?? "native",
        compactionReserve: s.compactionReserve ?? 95,
        skillMode: s.skillMode,
        reminders: s.reminders ?? "native",
        ttsr: s.ttsr ?? "native",
        intentTracing: s.intentTracing ?? "native",
        bashOutput: s.bashOutput ?? "native",
        autoPrune: s.autoPrune ?? "native",
        promptTemplate: prepared.template,
      };
      const report = await native.sync(ctx, state);
      s.nativeStatus = {
        available: report.available,
        ...(report.reason ? { reason: report.reason } : {}),
        applied: report.applied,
        cleared: report.cleared,
        ...(report.compaction ? { compaction: report.compaction } : {}),
      };
      if(prepared.template&&report.available&&report.applied.includes("systemPromptTemplates")){
        s.promptTemplate=prepared.template;
        s.promptTemplateReason=undefined;
      }else{
        s.promptTemplate=null;
        s.promptTemplateReason=prepared.template
          ? report.reason??(report.available?"systemPromptTemplates override was not applied":"native settings unavailable")
          : prepared.reason;
      }
    } catch (e) {
      s.nativeStatus = { available: false, reason: String(e), applied: [], cleared: [] };
      s.promptTemplate=null;
      s.promptTemplateReason=prepared.template?`native sync failed: ${String(e)}`:prepared.reason;
    }
  }
  async function clearNative(s: State, ctx: NativeContext) {
    try { await native.clear(ctx); } catch { /* session-scoped overrides die with the session */ }
    s.nativeStatus = undefined;
    s.promptTemplate=null;
    s.promptTemplateReason="session-only native overrides cleared";
  }
  // Pressure (percent) and window from one host usage reading; unknown fields stay null.
  function usageReading(usage: unknown): { pressure: number | null; contextWindow: number | null } {
    if (!usage || typeof usage !== "object") return { pressure: null, contextWindow: null };
    const { percent: reported, tokens: rawTokens, contextWindow: rawWindow } = usage as { percent?: unknown; tokens?: unknown; contextWindow?: unknown };
    const contextWindow = typeof rawWindow === "number" && Number.isFinite(rawWindow) && rawWindow > 0 ? rawWindow : null;
    if (typeof reported === "number" && Number.isFinite(reported)) return { pressure: reported, contextWindow };
    if (typeof rawTokens !== "number" || !Number.isFinite(rawTokens) || contextWindow === null) return { pressure: null, contextWindow };
    const computed = 100 * rawTokens / contextWindow;
    return { pressure: Number.isFinite(computed) ? computed : null, contextWindow };
  }
  async function contextReading(ctx: { getContextUsage?: () => unknown } | null | undefined): Promise<{ pressure: number | null; contextWindow: number | null }> {
    try {
      if (typeof ctx?.getContextUsage !== "function") return { pressure: null, contextWindow: null };
      return usageReading(await ctx.getContextUsage());
    } catch { return { pressure: null, contextWindow: null }; }
  }
  const reply = (text: string) => ({content: [{type: "text" as const, text}], details: {}});

  // Only request-shape rejections justify undoing the adoption that preceded
  // the request. Rate limits, 5xx, network failures and aborts do not.
  function rejectionReason(errorMessage: string): string | null {
    const text = errorMessage;
    const status = text.match(/\b(?:http|statusCode|status(?:\s+code)?|response(?:\s+status)?|code|error)\b[^0-9\n]{0,24}\b(400|413|415|422)\b/i)?.[1]
      ?? text.match(/\b(400|413|415|422)\s*(?:bad request|payload too large|request entity too large|unsupported media type|unprocessable(?: entity)?)\b/i)?.[1]
      ?? text.match(/(?:^|\n)\s*(400|413|415|422)\b/)?.[1];
    if (status) return `HTTP ${status}`;
    const named = text.match(/\b(bad request|payload too large|request entity too large|unsupported media type|unprocessable entity)\b/i)?.[1];
    if (named) {
      const code = /bad request/i.test(named) ? 400 : /payload too large|request entity too large/i.test(named) ? 413 : /unsupported media type/i.test(named) ? 415 : 422;
      return `HTTP ${code}`;
    }
    if (/\binvalid[_\s-]?(?:api[_\s-]?)?request\b/i.test(text) || /\brequest (?:is |was )?invalid\b/i.test(text)) return "invalid request";
    if (/\btool[_ ]?(?:use|result|calls?|messages?)\b[^.\n]{0,200}\b(?:pair|paired|pairing|match|mismatch|missing|without|unmatched|orphan|correspond|must|expect|preced)/i.test(text) ||
      /\b(?:pair|paired|pairing|match|mismatch|missing|without|unmatched|orphan|preced)[^.\n]{0,200}\btool[_ ]?(?:use|result|calls?|messages?)\b/i.test(text) ||
      /\brole\s*['"]?tool['"]?[^.\n]{0,200}\btool[_ ]?calls?\b/i.test(text)) return "tool_use/tool_result pairing";
    if (/\bvalidation\b[^.\n]{0,40}\b(?:error|failed|failure|exception)\b/i.test(text) ||
      /\b(?:error|failed|failure)\b[^.\n]{0,40}\bvalidation\b/i.test(text) ||
      /\b(?:failed|unable)\s+to\s+validate\b/i.test(text)) return "validation";
    return null;
  }

  // OMP runs notes-backed context windows only while all four tools are active
  // (agent-session EXPERIMENTAL_CONTEXT_REQUIRED_TOOLS). Read-only: Freehand never sets the flag.
  const OMP_NOTES_TOOLS=["context_notes","new_context","read","grep"];
  async function readOmpNotes(ctx:any):Promise<boolean|null> {
    try {return await native.ompFlag?.(ctx,"compactionExperimentalContextManagement")??null;} catch {return null;}
  }
  async function refreshOmpNotes(s:State,ctx:any) {
    const on=await readOmpNotes(ctx);
    if(on===null||on===s.ompNotes)return;
    const before=s.ompNotes;
    s.ompNotes=on;
    // Other built-in profiles already retain these tools. Custom is an exact list.
    if(s.profile==="bash"&&OMP_NOTES_TOOLS.every(t=>s.original.includes(t))){
      try {await apply(s,s.profile);} catch(e) {
        s.ompNotes=before;
        notifyUI(ctx,`Freehand: tool selection unchanged after OMP notes setting changed: ${String(e)}`,"warning");
      }
    }
  }
  // Edit timing owns when every context edit reaches the model. With cache-aware timing a
  // new or changed freehand_context edit is held, like a transcript-file edit, until the
  // cache is cold or the edit pays back its cache rebuild; immediate applies it at once.
  function timedToolEdits(s:State,ctx:any,messages:any[],branch:readonly any[],edits:Map<string,string>):Map<string,string> {
    const r=rt(s);
    const previous=r.appliedToolEdits;
    const commit=(out:Map<string,string>)=>{r.appliedToolEdits=out;return out;};
    if(s.editTiming!=="cache-aware")return commit(edits);
    const pending=[...edits].filter(([id,text])=>s.layout?.positions.has(id)&&!s.ambiguousIds?.has(id)&&previous?.get(id)!==text);
    if(!pending.length)return commit(edits);
    const heldIds=new Set(pending.map(([id])=>id));
    const visible=new Map(edits);
    for(const id of heldIds){
      const last=previous?.get(id);
      if(last===undefined)visible.delete(id);else visible.set(id,last);
    }
    let decision;
    try {
      const doc=buildTranscript(messages,branch,new Map([...visible].filter(([id])=>!ASSISTANT_ID.test(id))),emptyStructural(),"safe",{incremental:false});
      decision=cacheEditDecision({doc,changes:{status:"changed",toolEdits:pending.map(([id,replacement])=>({id,replacement})),omitGroups:[],restoreGroups:[],notes:[],textEdits:[],assistantEdits:[],noteDrops:[],notesChanged:false} as any,model:modelKey(ctx),lastModel:r.lastRequestModel??null,lastRequestAt:r.lastRequestAt,now:Date.now(),inputCost:ctx.model?.cost?.input,cacheReadCost:ctx.model?.cost?.cacheRead,cacheWriteCost:ctx.model?.cost?.cacheWrite,requestsSoFar:countRecordedRequests(branch)});
    } catch { return commit(edits); }
    if(decision.apply)return commit(edits);
    const calls=Number.isFinite(decision.breakEvenCalls)?Math.ceil(decision.breakEvenCalls):"∞";
    r.status=`freehand_context edit held (cache-aware edit timing, ~${calls} calls to break even)`;
    return commit(visible);
  }
  async function apply(s: State, profile: Profile, requestedCustom?:string[]) {
    // Keep the full pre-filter native selection across all restricted profiles.
    // Never discover/activate tools that were absent from this baseline.
    const original = isRestricted(s.profile) ? s.original.slice() : pi.getActiveTools().filter(t=>t!==TOOL);
    // Native + Lean also filters tools. Keep the OMP baseline's memory tools so
    // restoring Native memory (or turning off Freehand) can bring them back.
    if(s.profile==="context")for(const t of s.original)if(MEMORY_TOOLS.has(t)&&!original.includes(t))original.push(t);
    const custom=requestedCustom===undefined?s.customTools:validateCustomTools(requestedCustom);
    let native=original;
    // Each setting owns one thing. Memory exposure decides OMP's memory tools in every
    // profile; OMP's notes-backed context windows keep the tools they need in every
    // profile, so a tool profile never switches off an OMP compaction feature.
    const memory=(t:string)=>MEMORY_TOOLS.has(t);
    const keepNotes=s.ompNotes===true&&OMP_NOTES_TOOLS.every(t=>original.includes(t));
    if(profile==="context"&&s.memoryMode==="lean") native=original.filter(t=>!memory(t));
    if(profile==="hybrid") native=original.filter(t=>memory(t)?s.memoryMode==="native":KEEP.has(t));
    if(profile==="bash"){
      const checkpointPair=OMP_CHECKPOINT_TOOLS.every(t=>original.includes(t));
      native=original.filter(t=>t==="bash"||OMP_COORDINATION_TOOLS.has(t)||
        (checkpointPair&&OMP_CHECKPOINT_TOOLS.some(name=>name===t))||
        (keepNotes&&OMP_NOTES_TOOLS.includes(t))||(memory(t)&&s.memoryMode==="native"));
    }
    if((profile==="hybrid"||profile==="bash")&&!native.includes("bash")) throw new Error("Bash is unavailable; refusing restricted Bash-based mode.");
    if(profile==="custom") {
      if(!custom?.length) throw new Error("No custom toolset. Use /freehand tools custom <comma-separated exact tool names>.");
      const missing=custom.filter(t=>!original.includes(t));
      if(missing.length) throw new Error(`Tools not in the native baseline: ${missing.join(", ")}. Selection unchanged.`);
      native=original.filter(t=>(custom.includes(t)&&(!memory(t)||s.memoryMode==="native"))||t==="wait"||t==="yield");
    }
    // contextAccess=file: the transcript file is the only context surface, as in FreeHand.
    const desired=profile === "off" || s.contextAccess === "file" ? native : [...native, TOOL];
    const before=pi.getActiveTools();
    if(before.length!==desired.length||before.some((t,i)=>t!==desired[i]))await pi.setActiveTools(desired);
    // Commit our state only after the host accepts the selection.
    s.original=original;
    s.customTools=custom;
    s.profile=profile;
    s.dynamicGrant=undefined;
    s.layout=undefined;
    s.ambiguousIds=undefined;
    s.active=[];
    s.assistantRows=undefined;s.assistantDiagnostics=undefined;s.assistantReplay=undefined;s.assistantApplied=0;
    if(profile==="off")s.assistantGrant=undefined;
    s.cleanupOpportunityOpen=false;
    s.promptReport=undefined; s.promptCache=undefined;
  }

  // Native selection only. Never activate a tool absent from the pre-filter
  // baseline or an exact, user-authorized session grant. No invocation wrapper.
  function registeredNames():Set<string> {
    const rows=pi.getAllTools();
    if(!Array.isArray(rows))throw new Error("Native tool registry unavailable");
    return new Set(rows.filter(t=>typeof t?.name==="string").map(t=>t.name));
  }
  function dynamicStatus(s:State,ctx:any) {
    const active=pi.getActiveTools(), g=s.dynamicGrant;
    let registered:Set<string>|undefined;
    try {registered=registeredNames();} catch { /* fail closed */ }
    const enabled=!!g&&!g.revoked&&g.model===modelKey(ctx)&&isRestricted(s.profile)&&!!registered;
    return {enabled,model:modelKey(ctx),profile:s.profile,authorized:enabled?g!.names:[],cleanupPending:!!g?.revoked,
      available:enabled?g!.names.filter(t=>registered!.has(t)&&s.original.includes(t)&&!active.includes(t)):[],
      added: g?[...g.added].filter(t=>active.includes(t)):[],
      registryAvailable:!!registered,
      note:"Optional native selection; exact user grant, loaded session/model only. No tool invocation, global settings, approval changes, or automatic polling. Names are OMP enabled-tool names, not guaranteed direct provider schemas."};
  }
  // Read-only discovery of the documented prerequisites for native notes-backed
  // rollover. The native host owns effective settings, safety and scheduling.
  function nativeContextStatus(s:State,ctx:any) {
    const required=OMP_NOTES_TOOLS;
    const configured=s.ompNotes??null;
    let active:string[];
    try {const tools=pi.getActiveTools();if(!Array.isArray(tools))throw new Error("selection unavailable");active=tools;} catch {
      return {status:"selection-unknown",required,selected:null,missing:null,authorizedInactive:null,note:"Native context settings and availability are unknown. No compaction or settings change performed."};
    }
    const selected=required.filter(t=>active.includes(t)), missing=required.filter(t=>!active.includes(t));
    let authorizedInactive:string[]|null=null;
    try {const d=dynamicStatus(s,ctx);if(d.registryAvailable)authorizedInactive=missing.filter(t=>d.available.includes(t));} catch { /* no authorization inferred */ }
    return {status:missing.length?"prerequisites-not-selected":"prerequisites-selected",configured,required,selected,missing,authorizedInactive,
      note:"OMP needs Notes-backed context windows enabled and all four tools. Freehand preserves the tools in built-in profiles if OMP enabled them. A custom tool list must include them explicitly. Existing OMP notes stay in model context, not in the editable transcript. OMP owns rollover and history recovery."};
  }
  async function revokeDynamic(s:State) {
    const g=s.dynamicGrant;
    if(!g)return;
    if(s.dynamicBusy)throw new Error("Tool selection is busy");
    g.revoked=true; // Deny further model changes even if native cleanup fails.
    s.dynamicBusy=true;
    try {
      const before=pi.getActiveTools();
      const desired=before.filter(t=>!g.added.has(t));
      if(desired.length!==before.length)await pi.setActiveTools(desired);
      const after=pi.getActiveTools();
      if(after.some(t=>g.added.has(t)))throw new Error("Host retained a dynamically added tool; check native selection");
      s.dynamicGrant=undefined;
    } finally {s.dynamicBusy=false;}
  }
  async function activateDynamic(s:State,ctx:any,params:any,signal?:AbortSignal) {
    if(signal?.aborted)return {changed:false,reason:"Cancelled"};
    if(params.id===undefined&&params.ids===undefined)return dynamicStatus(s,ctx);
    if(s.dynamicBusy)return {changed:false,reason:"Tool selection is busy"};
    const state=dynamicStatus(s,ctx);
    if(!state.enabled)return {changed:false,reason:"Dynamic tool grant is off or unavailable. User may grant exact names via /freehand dynamic allow <names>.",...state};
    const g=s.dynamicGrant!;
    const names=validateCustomTools(params.ids===undefined?[params.id]:params.ids);
    if(params.id!==undefined&&params.ids!==undefined)throw new Error("Use id or ids, not both");
    const available=registeredNames();
    const missing=names.filter(t=>!g.names.includes(t)||!s.original.includes(t)||!available.has(t));
    if(missing.length)return {changed:false,reason:"Not in the current exact user grant and native registry",rejected:missing,...state};
    const before=pi.getActiveTools();
    const additions=names.filter(t=>!before.includes(t));
    if(!additions.length)return {changed:false,reason:"Already enabled",...state};
    if(!before.includes(TOOL))return {changed:false,reason:"Freehand is no longer in the native active selection"};
    if(signal?.aborted)return {changed:false,reason:"Cancelled"};
    s.dynamicBusy=true;
    try {
      let failed=false;
      try {await pi.setActiveTools([...before,...additions]);} catch {failed=true;}
      const after=pi.getActiveTools();
      // Record actual additions even if host throws after partial application.
      for(const t of additions)if(after.includes(t))g.added.add(t);
      const effective=additions.filter(t=>after.includes(t));
      const lost=before.filter(t=>!after.includes(t));
      return {changed:effective.length>0,requested:names,enabledNow:effective,missing:additions.filter(t=>!after.includes(t)),lostPrevious:lost,
        status:failed||lost.length||effective.length!==additions.length?"host-partial-or-rejected":"native-selection-updated",
        ...dynamicStatus(s,ctx),next:"Use native tool inventory/commands if exposed by the host on subsequent requests. No direct execution by Freehand."};
    } finally {s.dynamicBusy=false;}
  }
  function ompSessionTools(names:readonly string[]) {
    const selected=new Set(names);
    return {coordination:[...OMP_COORDINATION_TOOLS].filter(t=>selected.has(t)),
      investigation:OMP_CHECKPOINT_TOOLS.filter(t=>selected.has(t)),
      context:["context_notes","new_context"].filter(t=>selected.has(t))};
  }
  function toolStatus(s:State) {
    const active=pi.getActiveTools();
    return {profile:s.profile,baseline:s.original,active,customTools:s.customTools??null,ompSessionTools:ompSessionTools(active),
      scope:"Bash replaces ordinary file tools, not live OMP session capabilities. Custom keeps an explicit native tool list. The host still controls permissions and direct versus discoverable exposure."};
  }

  function memoryStatus(s: State) {
    return {mode:s.memoryMode, profile:s.profile,
      baseline:s.original.filter(t=>MEMORY_TOOLS.has(t)),
      active:pi.getActiveTools().filter(t=>MEMORY_TOOLS.has(t)),
      scope:"Active-agent top-level tool selection only; applies to native, hybrid and bash tool access; custom lists only retain explicitly selected memory tools. Native mounted commands are separate. No backend, retention, scoping or permission settings are changed."};
  }

  function effortStatus(s:State,ctx:any) {
    const model=modelKey(ctx);
    if(s.effortGrant && s.effortGrant.modelKey!==model) s.effortGrant=undefined;
    const current=pi.getThinkingLevel()??null;
    const advertised=effortChoices(ctx);
    const ceiling=s.effortGrant?.ceiling??null;
    const allowed=ceiling===null?[]:advertised.filter(e=>EFFORTS.indexOf(e)<=EFFORTS.indexOf(ceiling));
    return {model,current,enabled:!!s.effortGrant&&s.profile!=="off",ceiling,advertised,allowed,
      scope:"Effective session effort reported by OMP, not a provider wire measurement. Manual changes remain available. No automatic effort changes or global default writes."};
  }

  function register(mode:"essential"|"discoverable") {
    if (registered) return;
    // Detect a previously loaded Freehand when OMP exposes its native inventory.
    if(typeof pi.getAllTools==="function"&&pi.getAllTools().some(t=>t?.name===TOOL))throw new Error("Duplicate Freehand tool detected. Load either the plugin or standalone extension, not both.");
    registeredLoadMode=mode;
    pi.registerTool({
      name: TOOL, label: "Freehand Context", loadMode: registeredLoadMode,
      description: "Freehand context controls; keeping stale output trimmed is the model's job, in one batch when a [Freehand context] reminder or alerted [FH pulse] appears. Use freehand_context(action=\"inspect\") after a [FH pulse] when candidates are unclear, freehand_context(action=\"drop\", ids=[\"<exact id>\"]) for strict stale IDs (1–100 per call), freehand_context(action=\"shorten\", id=\"<exact id>\", summary=\"<faithful summary>\") for useful evidence, and freehand_context(action=\"recall\", id=\"<exact id>\") before re-running a tool. history/groups locate old results; output/archive/cache recover records; restore/reset reverse edits. pulse/meter report resources; skills/models/effort/tools expose capabilities. help (query=topic or action) has details, including batch edits. Edits may affect cache; unknown usage is not zero. Preserve user/project constraints; delegate when useful.",
      parameters: z.object({
        action: z.enum(["inspect", "assistant_inspect", "archive", "cache", "output", "meter", "breakdown", "shorten", "drop", "recall", "restore", "reset", "skills", "prompt", "transcript_export", "transcript_apply", "transcript_discard", "effort", "models", "tools", "help", "pulse", "history", "groups"]),
        id: z.string().optional(), ids: z.array(z.string()).optional(), summary: z.string().optional(), offset: z.number().optional(), query:z.string().optional(), level:z.string().optional(),
      }),
      async execute(_id, params, signal, _update, ctx) {
        const s = get(ctx);
        if (!s || s.profile === "off") return reply("Freehand is disabled for this agent.");
        s.perf ??= { promptHits: 0, promptMisses: 0, promptBypasses: 0, contextScans: 0, contextMessages: 0, branchEntries: 0 };
        (s.perf.actions ??= {})[params.action] = (s.perf.actions[params.action] ?? 0) + 1;
        s.perf.lastAction = params.action;
        s.perf.lastActionTurn = s.observedTurns;
        if (params.action === "help") return reply(JSON.stringify(operationHelp(params.query),null,2));
        if (params.action === "pulse") {
          if(signal?.aborted)return reply("Cancelled.");
          return reply(await footer(ctx,s,pulseOptions(ctx,s)));
        }
        if (params.action === "tools") {
          try {return reply(JSON.stringify(await activateDynamic(s,ctx,params,signal),null,2));}
          catch(e) {return reply(JSON.stringify({changed:false,status:"unavailable-or-rejected",reason:String(e)},null,2));}
        }
        if (params.action === "models") {
          if(signal?.aborted) return reply("Cancelled.");
          try{return reply(JSON.stringify(modelDiscovery(ctx,params.query,params.offset),null,2));}
          catch{return reply(JSON.stringify({status:"unavailable",reason:"Host catalog query failed; native OMP selection remains available"}));}
        }
        if (params.action === "effort") {
          if(signal?.aborted) return reply("Cancelled.");
          try {
            const before=effortStatus(s,ctx);
            const requested=(params.level??"").trim().toLowerCase();
            if(!requested) return reply(JSON.stringify(before,null,2));
            if(!before.enabled) return reply("Effort control is off. Only the user can enable it with /freehand effort <ceiling>.");
            if(!isEffort(requested)||!before.allowed.includes(requested)) return reply(JSON.stringify({changed:false,reason:"Level is not supported or exceeds the user ceiling",...before},null,2));
            if(!isEffort(before.current)) return reply(JSON.stringify({changed:false,reason:"Current concrete effort unavailable; leave OMP in control",...before},null,2));
            if(requested===before.current) return reply(JSON.stringify({changed:false,reason:"Already at requested level",...before},null,2));
            // The host applies effort via session.setThinkingLevel(level), with persist=false by default.
            pi.setThinkingLevel(requested);
            const after=effortStatus(s,ctx);
            if(after.current!==requested) {
              // Never claim a requested setting was applied when the host clamps/declines it.
              // If an unexpected value was selected, restore the previous concrete level.
              if(after.current!==before.current && after.model===before.model) pi.setThinkingLevel(before.current);
              return reply(JSON.stringify({changed:false,reason:"Host did not realize requested effort; attempted to restore previous concrete level if needed",requested,previous:before.current,...effortStatus(s,ctx)},null,2));
            }
            return reply(JSON.stringify({changed:true,previous:before.current,requested,...after,note:"For subsequent requests; no extra inference triggered by the extension."},null,2));
          } catch(e) {return reply(`Effort operation failed: ${String(e)}. Check current level with the native OMP selector.`);}
        }
        const offset = Number.isFinite(params.offset) ? Math.max(0, Math.floor(params.offset!)) : 0;
        if (params.action === "prompt") return reply(JSON.stringify(s.promptReport??{mode:s.skillMode,promptMode:s.promptMode,status:"not-prepared-yet"},null,2));
        if (params.action === "skills") {
          const query=(params.query??"").trim().toLowerCase();
          const words=query.split(/\s+/).filter(Boolean);
          const rows=s.catalog.map(row=>({row,score:words.reduce((n,w)=>n+(row.name.toLowerCase().includes(w)?3:row.description.toLowerCase().includes(w)?1:0),0)})).filter(r=>!words.length||r.score>0).sort((a,b)=>b.score-a.score).map(r=>r.row);
          return reply(JSON.stringify({mode:s.skillMode,status:s.promptReport?.status??"not-prepared",query,total:rows.length,offset,results:rows.slice(offset,offset+12),note:"Only verified catalog entries from the main prompt. Skill descriptions are metadata; read the actual skill through the native read tool before use."},null,2));
        }
        if (params.action === "breakdown") return reply(JSON.stringify(await breakdown(ctx), null, 2));

        const branch = ctx.sessionManager.getBranch();
        const savedEdits = readEdits(branch);
        const edits = s.editsPaused ? new Map<string,string>() : new Map([...savedEdits].filter(([id])=>!s.ambiguousIds?.has(id)));
        if(params.action==="history")return reply(JSON.stringify(historySearch(branch,params.query,offset,signal),null,2));
        if(params.action==="groups")return reply(JSON.stringify(contextGroups(s,branch,edits,params.query,params.id,offset,signal),null,2));
        if(params.action==="assistant_inspect") {
          if(signal?.aborted)return reply("Cancelled.");
          return reply(JSON.stringify(assistantInspect(s,ctx,savedEdits,offset),null,2));
        }
        if(params.action==="output") {
          if(signal?.aborted)return reply("Cancelled.");
          return reply(JSON.stringify(outputDiscovery(s,branch,params.id,params.ids,signal),null,2));
        }
        if(params.action==="archive"||params.action==="cache") {
          if(signal?.aborted)return reply("Cancelled.");
          return reply(JSON.stringify(params.action==="archive"?archivedResults(s,branch,params.query,offset,signal):cacheAwareness(s,branch,ctx,edits,params.id,params.ids),null,2));
        }
        if (params.action.startsWith("transcript_")) {
          if(s.editsPaused && params.action!=="transcript_discard") return reply("Context edits are paused by the user. /freehand edits resume re-enables them.");
          if(signal?.aborted) return reply("Cancelled.");
          if(s.transcriptBusy) return reply("A transcript operation is already in progress.");
          s.transcriptBusy=true;
          try {
            if(params.action==="transcript_export") {
              // query and offset are scoped to other actions. Ignore them here,
              // even if the provider populates them; exact IDs remain mandatory.
              return reply(JSON.stringify(exportTranscript(s,edits,params.id,params.ids),null,2));
            }
            if(params.action==="transcript_discard") return reply(JSON.stringify(discardTranscript(s)));
            const changes=prepareTranscriptEdits(s,edits);
            if(signal?.aborted) return reply("Cancelled; no changes committed.");
            if(changes.length){await pi.appendEntry(BATCH_ENTRY,{edits:changes});const set=s.editedIds??=new Set();for(const c of changes){if(c.replacement===null)set.delete(c.id);else set.add(c.id);}}
            // Cleanup failure must not misreport an already committed batch as failed.
            let cleanup:unknown;
            try { cleanup=discardTranscript(s); } catch(e) { cleanup={warning:String(e)}; }
            return reply(JSON.stringify({applied:changes.length,ids:changes.map(c=>c.id),cleanup,note:"Validated as one batch; original history preserved. Changes affect subsequent requests only."},null,2));
          } catch(e) { return reply(`Transcript operation failed: ${String(e)}`); }
          finally { s.transcriptBusy=false; }
        }
        if(s.transcriptBusy && ["shorten","drop","restore","reset"].includes(params.action)) return reply("A context edit operation is in progress; retry afterward.");
        if(s.editsPaused && ["shorten","drop"].includes(params.action)) return reply("Context edits are paused by the user. /freehand edits resume re-enables them.");
        if (params.action === "inspect" || params.action === "meter") {
          const editableIds=new Set(s.editsPaused?[]:eligible(s).map(m=>m.toolCallId));
          const rows = s.active.map(m => ({
            id: m.toolCallId, tool: m.toolName, chars: textOf(m).length,
            visibleChars: edits.get(m.toolCallId)?.length ?? textOf(m).length,
            edited: edits.has(m.toolCallId), savedEdit: savedEdits.has(m.toolCallId), editable: editableIds.has(m.toolCallId),
          })).sort((a,b) => b.visibleChars - a.visibleChars);
          return reply(JSON.stringify({
            profile: s.profile, contextEdits:{mode:s.editsPaused?"paused":"active",saved:savedEdits.size}, prompt:s.promptReport??null, context: await ctx.getContextUsage(), effort:effortStatus(s,ctx),
            usage: usageFrom(branch), resources: resourceLedger(ctx), ...(params.action === "meter" ? {treeResources:treeResources(ctx,signal,offset),nativeContext:nativeContextStatus(s,ctx)} : {}), liveUsage: liveReport(s), elapsedSinceLoadSeconds: Math.round((Date.now()-s.started)/1000),
            usageScope: "usage is assistant-only on current branch; resources is the separate native indexed session ledger; treeResources is an alternative call-record view. Never add these views. Context is OMP's estimate, not exact post-edit wire tokens.",
            estimatedTextCharsRemoved: rows.reduce((n,r) => n + r.chars-r.visibleChars,0),
            assistantEdits:{enabled:assistantAllowed(s,ctx),saved:[...savedEdits.keys()].filter(id=>ASSISTANT_ID.test(id)).length,estimatedTextCharsRemoved:assistantAllowed(s,ctx)&&!s.editsPaused&&s.assistantReplay?.status!=="size-guard-bypassed"?(s.assistantRows??[]).reduce((n,r)=>n+Math.max(0,r.text.length-(edits.get(r.id)?.length??r.text.length)),0):0},
            ...(params.action === "inspect" ? {reclaimable: await reclaimableReport(ctx, s, edits), total: rows.length, offset, pageSize:25, returned:rows.slice(offset,offset+25).length, nextOffset:offset+25<rows.length?offset+25:null, results: rows.slice(offset,offset+25)} : {}),
          },null,2));
        }
        if (signal?.aborted) return reply("Cancelled.");
        if (params.action === "reset" || params.action === "restore") {
          // Reset and multi-restore are one journal transaction. They remain available
          // when the overlay is paused, and never restore compacted-away messages.
          let ids:string[];
          if(params.action==="reset") ids=[...savedEdits.keys()];
          else {
            const one=typeof params.id==="string"&&params.id.trim()?params.id:undefined;
            const many=Array.isArray(params.ids)&&params.ids.length?params.ids:undefined;
            if((one&&many)||(!one&&!many)|| (many&&(many.length>100||many.some(x=>typeof x!=="string"||!x.trim())||new Set(many).size!==many.length))) return reply("Supply id or 1–100 distinct exact IDs, not both.");
            ids=one?[one]:many!;
            if(ids.some(id=>!savedEdits.has(id))) return reply("No edit for one or more selected IDs; nothing restored.");
          }
          if(!ids.length) return reply("No saved edits on current branch.");
          s.transcriptBusy=true;
          try {
            if(s.transcript)discardTranscript(s);
            await pi.appendEntry(BATCH_ENTRY,{edits:ids.map(id=>({id,replacement:null} satisfies Edit))});
            for(const id of ids)s.editedIds?.delete(id);
            return reply(`Cleared ${ids.length} edits on current branch. Originals are visible if still in active context; compacted-away messages are not reinserted.`);
          } finally {s.transcriptBusy=false;}
        }
        if (params.action === "drop" && Array.isArray(params.ids) && params.ids.length) {
          if (params.id !== undefined) return reply("Supply id or ids, not both.");
          const ids = params.ids;
          if (ids.length > 100 || ids.some(x => typeof x !== "string" || !x.trim()) || new Set(ids).size !== ids.length) return reply("Supply 1–100 distinct exact IDs.");
          // Apply every applicable ID in one journal entry; report the rest by reason.
          const active = new Map(s.active.map(m => [m.toolCallId, m]));
          const eligibleNow = new Set(eligible(s));
          const resultCounts = new Map<string, number>();
          for (const e of branch) if (e.type === "message" && isResult(e.message)) resultCounts.set(e.message.toolCallId, (resultCounts.get(e.message.toolCallId) ?? 0) + 1);
          const applicable: string[] = [];
          const skipped: Record<string, number> = {};
          let droppedTokens = 0;
          for (const id of ids) {
            const current = active.get(id);
            const visible = current ? textOf(current) : "";
            let skip: string | null = null;
            if (ASSISTANT_ID.test(id)) skip = "assistant";
            else if (!current || !eligibleNow.has(current) || (resultCounts.get(id) ?? 0) > 1) skip = "not-eligible";
            else if (savedEdits.has(id)) skip = "already-edited";
            else if (visible.length <= 120) skip = "too-small";
            else if (markerFor(id).length >= visible.length) skip = "would-not-reduce";
            if (skip) {
              skipped[skip] = (skipped[skip] ?? 0) + 1;
              continue;
            }
            applicable.push(id);
            droppedTokens += Math.max(0, textTokens(visible) - textTokens(markerFor(id)));
          }
          const label: Record<string, string> = { assistant: "assistant message", "not-eligible": "not eligible", "already-edited": "already edited", "too-small": "too small", "would-not-reduce": "would not reduce" };
          const skippedCount = ids.length - applicable.length;
          const skippedText = Object.entries(skipped).map(([reason, count]) => `${count} ${label[reason]}`).join(", ");
          if (!applicable.length) return reply(`Nothing dropped; skipped ${skippedCount}: ${skippedText}.${skipped.assistant ? " Assistant messages do not support drop; use shorten, recall or restore." : ""}`);
          s.transcriptBusy = true;
          try {
            if (s.transcript) discardTranscript(s);
            await pi.appendEntry(BATCH_ENTRY, { edits: applicable.map(id => ({ id, replacement: markerFor(id) } satisfies Edit)) });
            const set = s.editedIds ??= new Set();
            for (const id of applicable) set.add(id);
            const dropped = `${applicable.length} ${applicable.length === 1 ? "result" : "results"}`;
            const skip = skippedCount ? `; skipped ${skippedCount}: ${skippedText}` : "";
            return reply(`Dropped ${dropped} (≈${formatTokenCount(droppedTokens)} tokens)${skip}.${s.editTiming==="cache-aware"?" Edit timing is cache-aware, so the drop reaches the model once the cache is cold or it pays back its cache rebuild; the meter reports a held edit.":""}`);
          } finally { s.transcriptBusy = false; }
        }
        const id = params.id;
        if (!id) return reply("Provide a tool result ID from inspect.");
        if(ASSISTANT_ID.test(id)) {
          const originals=recordedAssistants(branch);
          const row=[...originals.values()].find(r=>r.id===id);
          if(!row)return reply("Assistant ID is missing, ambiguous, or no longer matches the recorded unsigned text.");
          if(params.action==="recall") {
            if(typeof params.query==="string"&&params.query.trim())return reply(JSON.stringify({...searchRecordedText(row.text,params.query,offset),scope:"Recorded unsigned assistant text only; offset counts matching lines."},null,2));
            const start=Math.min(offset,row.text.length),end=Math.min(start+12000,row.text.length);
            return reply(`Original assistant text: chars [${start}, ${end}) of ${row.text.length}; returned=${end-start}; nextOffset=${end<row.text.length?end:"none"}.\n${row.text.slice(start,end)}`);
          }
          if(params.action!=="shorten")return reply("Assistant messages support shorten, recall and restore only; no drop or transcript export.");
          if(!assistantAllowed(s,ctx))return reply("Assistant editing is off or unsupported for this model. User may enable /freehand assistant on for the active model/API.");
          const current=s.assistantRows?.find(r=>r.id===id&&r.fingerprint===row.fingerprint);
          if(!current)return reply("Choose an active eligible historical assistant message from assistant_inspect.");
          if(params.ids?.length)return reply("Assistant shorten requires one exact id.");
          const summary=params.summary?.trim()??"";
          if(!summary)return reply("Provide a nonempty faithful summary.");
          const replacement=`${markerFor(id)}\n${summary}`;
          if(replacement.length>=(edits.get(id)?.length??row.text.length))return reply("Replacement would not reduce visible text.");
          s.transcriptBusy=true;
          try{
            if(s.transcript)discardTranscript(s);
            await pi.appendEntry(ENTRY,{id,replacement} satisfies Edit);
            return reply("Saved assistant text overlay for subsequent requests; original branch history unchanged. Provider replay compatibility is experimental; inspect assistant_inspect after the next request for guard/recovery status. Native context_notes/new_context is an alternative if available.");
          }finally{s.transcriptBusy=false;}
        }
        const current = s.active.find(m => m.toolCallId === id);
        const originals = branch.flatMap(e => e.type === "message" && isResult(e.message) && e.message.toolCallId===id ? [e.message] : []);
        const original=originals[0];
        if (params.action === "recall") {
          if(originals.length>1||s.active.filter(m=>m.toolCallId===id).length>1)return reply("Ambiguous result ID; recall refused.");
          const m = original ?? current;
          if (!m) return reply("Result not found on current branch.");
          const full = textOf(m);
          if(typeof params.query === "string" && params.query.trim()) {
            if(!textOnly(m)) return reply("Search recall requires a recorded text-only result. Omit query for ordinary recall.");
            return reply(JSON.stringify(searchRecordedText(full,params.query,offset),null,2));
          }
          const start=Math.min(offset,full.length), end=Math.min(start+12000,full.length);
          return reply(`Original text: chars [${start}, ${end}) of ${full.length}; returned=${end-start}; nextOffset=${end<full.length?end:"none"}; non-text blocks not returned.\n${full.slice(start,end)}`);
        }
        if (!current || !eligible(s).includes(current) || originals.length>1) return reply("Choose an active text-only tool result with an unambiguous ID.");
        const marker = markerFor(id);
        const summary = params.summary?.trim() ?? "";
        if (params.action === "shorten" && !summary) return reply("Provide a nonempty summary.");
        const replacement = params.action === "drop" ? marker : `${marker}\n${summary}`;
        if (replacement.length >= (edits.get(id)?.length ?? textOf(current).length)) return reply("Replacement would not reduce visible text.");
        s.transcriptBusy=true;
        try {
          if(s.transcript)discardTranscript(s);
          await pi.appendEntry(ENTRY,{id,replacement} satisfies Edit);
          (s.editedIds ??= new Set()).add(id);
          return reply(s.editTiming==="cache-aware"?"Saved; raw history and tool pairing preserved. Edit timing is cache-aware, so it reaches the model once the cache is cold or the edit pays back its cache rebuild; the meter reports a held edit.":"Saved for subsequent requests; raw history and tool pairing preserved.");
        } finally {s.transcriptBusy=false;}
      },
    });
    registered = true;
  }

  function scopedRows(saved:SavedProfile):SavedProfile[] {
    const {modelProfiles,...primary}=saved;
    return [primary,...(modelProfiles??[])];
  }
  // The live session configuration as a saved profile (profile save / model binding).
  function sessionSnapshot(s:State,onlyModel:string|null):SavedProfile {
    return {version:1,profile:s.profile,memoryMode:s.memoryMode,promptMode:s.promptMode,skillMode:s.skillMode,autoTelemetry:s.autoTelemetry,effortGrant:s.profile!=="off"?s.effortGrant??null:null,...(onlyModel?{onlyModel}:{}),...(s.customTools?{customTools:s.customTools}:{}),
      ...(s.cues?{cues:s.cues}:{}),...(typeof s.meter==="boolean"?{meter:s.meter}:{}),...(s.meterStyle?{meterStyle:s.meterStyle}:{}),...(s.editTiming?{editTiming:s.editTiming}:{}),...(s.contextAccess?{contextAccess:s.contextAccess}:{}),...(s.transcriptScope?{transcriptScope:s.transcriptScope}:{}),
      ...(s.compactionMode?{compactionMode:s.compactionMode}:{}),...(typeof s.compactionReserve==="number"?{compactionReserve:s.compactionReserve}:{}),...(typeof s.promptProjectContext==="boolean"?{promptProjectContext:s.promptProjectContext}:{}),...(s.reminders?{reminders:s.reminders}:{}),...(s.ttsr?{ttsr:s.ttsr}:{}),...(s.intentTracing?{intentTracing:s.intentTracing}:{}),...(s.bashOutput?{bashOutput:s.bashOutput}:{}),...(s.autoPrune?{autoPrune:s.autoPrune}:{})};
  }
  async function restoreProfile(s:State,ctx:any,saved:SavedProfile|null) {
    const legacy=saved?.onlyModel?scopedRows(saved).find(row=>row.onlyModel===modelKey(ctx)):saved;
    // A model rule or session preset names this model explicitly, so a missing
    // legacy model binding does not turn it off.
    const explicit=s.presetSource==="model"||s.presetSource==="session"||s.presetSource==="role-config"||s.presetSource==="model-config";
    const pref=presetPreferences(s);
    const selected=mergePreferences<SavedProfile>(legacy,!!saved?.onlyModel&&!legacy&&!explicit,pref);
    // Discard a transient export before changing its owning profile. Historical edits
    // remain in the branch journal; off mode does not apply those edits.
    discardTranscript(s);
    s.active=[];s.assistantRows=undefined;s.assistantDiagnostics=undefined;s.assistantReplay=undefined;s.assistantApplied=0;s.layout=undefined;s.ambiguousIds=undefined;s.editedIds=undefined;s.cleanupOpportunityOpen=false;s.catalog=[];s.promptReport=undefined;s.lastFooter=undefined;
    s.promptCache=undefined;
    if(s.presetSource==="role-config"||s.presetSource==="model-config"||pref.contextEditing==="paused"||pref.contextEditing==="enabled")s.editsPaused=pref.contextEditing==="paused";
    s.uiPrefs=effectiveUi(pref);
    s.memoryMode=selected?.memoryMode??"native";s.promptMode=selected?.promptMode??"normal";
    s.skillMode=selected?.skillMode??"full";s.autoTelemetry=selected?.autoTelemetry??false;
    if(s.uiPrefs.uiTelemetry)s.autoTelemetry=false;
    applyMode(s,resolveModeSettings(pref,selected));
    rt(s).reminderSettings = resolveReminderSettings(pref);
    resetFreehandReminderState(reminderState(s), "all", Date.now());
    rt(s).reminderBatch = undefined;
    // Apply session-only native overrides before the profile's setActiveTools
    // triggers a base-prompt rebuild, so skill/compaction policy is in force.
    const requestedProfile=selected?.profile??(saved?.onlyModel?"off":"context");
    const scoped=s.presetSource==="role-config"||s.presetSource==="model-config";
    const noBash=scoped&&(requestedProfile==="hybrid"||requestedProfile==="bash")&&!(isRestricted(s.profile)?s.original:pi.getActiveTools()).includes("bash");
    const targetProfile=noBash?"context":requestedProfile;
    if(noBash)notifyUI(ctx,"Freehand: this agent has no Bash. Tool access uses its OMP selection; the rest of its configuration still applies.","info");
    await syncNative(s,ctx,targetProfile);
    // A meter defaults to every turn (FreeHand) unless an interval was set explicitly.
    if(s.meter&&typeof pref.telemetryInterval!=="number")s.uiPrefs={...s.uiPrefs,telemetryInterval:1};
    s.effortGrant=undefined;s.customTools=selected?.customTools;
    const g=selected?.effortGrant;
    if(selected?.profile!=="off" && g && g.modelKey===modelKey(ctx) && isEffort(pi.getThinkingLevel()) && effortChoices(ctx).some(e=>EFFORTS.indexOf(e)<=EFFORTS.indexOf(g.ceiling))) s.effortGrant=g;
    s.ompNotes=(await readOmpNotes(ctx))??undefined;
    try {await apply(s,targetProfile);}
    catch(e) {
      const fallback=saved?.onlyModel?"off":"context";
      s.memoryMode="native";s.promptMode="normal";s.skillMode="full";s.autoTelemetry=false;s.effortGrant=undefined;s.customTools=undefined;
      notifyUI(ctx,`Saved profile could not be applied; falling back to ${saved?.onlyModel?"off":"context-only"}: ${String(e)}`,"warning");
      await syncNative(s,ctx,fallback);
      await apply(s,fallback);
    }
    s.lastModel=modelKey(ctx);
  }
  // Freehand stays out of a stock session: no state or hooks, and leaked
  // ancestor overrides restored to their baselines for this session.
  async function isolateSession(ctx:any,id:string,snapshot:SettingsSnapshot|undefined,target:PresetTarget) {
    const known=isolatedSessions.get(id);
    if(known){known.snapshot=snapshot;known.target=target;return;}
    const stock={snapshot,target,rebuild:false};
    isolatedSessions.set(id,stock);
    try { stock.rebuild=(await native.isolate(ctx)).promptAffected; } catch { /* fail closed: no state or hooks */ }
  }
  async function activateSession(ctx:any,id:string,s:State):Promise<boolean> {
    const agent=ctx.agent;
    states.set(id,s);
    sessionAgents.set(id,{kind:agent.kind,name:agent.kind==="sub"&&typeof agent.name==="string"?agent.name.trim().toLowerCase():undefined});
    const profileLocation=await (options.resolvePath??(()=>resolveProfilePath(options.host?.getAgentDir)))();
    s.profileLocation=profileLocation;
    try {register(loadMode(s.nativeSettings?.preferences??{}));} catch(e){states.delete(id);sessionAgents.delete(id);if(isMainAgent(ctx))notifyUI(ctx,`Freehand startup refused: ${String(e)}`,"warning");return false;}
    let saved:SavedProfile|null=null;
    try {saved=readProfile(profileLocation.path);} catch(e) {if(isMainAgent(ctx))notifyUI(ctx,`Freehand profile ignored: ${String(e)}`,"warning");}
    s.savedScope=saved?.onlyModel?saved:undefined;
    await restoreProfile(s,ctx,saved);
    reviewRecoveredTransaction(s,ctx);
    return true;
  }
  function newState():State {
    const original = pi.getActiveTools().filter(t => t !== TOOL);
    return {memoryMode:"native",promptMode:"normal",skillMode:"full",catalog:[],profile:"off", original, active:[], started:Date.now(), samples:[], observedTurns:0, autoTelemetry:false, telemetryPrepared:0};
  }
  pi.on("session_start", async (_event,ctx) => {
    const agent = ctx?.agent;
    if (agent?.kind !== "main" && agent?.kind !== "sub") return;
    const id = ctx.sessionManager.getSessionId();
    if (states.has(id)) return;
    const s=newState();
    s.nativeSettings=await readNativeSettings(ctx.cwd,options.nativeSettings===true,options.readSettings,options.host);
    s.uiPrefs=effectiveUi(s.nativeSettings.preferences);
    const target=targetPreset(ctx,s.nativeSettings.preferences);
    if(target.preset==="stock")return isolateSession(ctx,id,s.nativeSettings,target);
    setActivePreset(s,target);
    if(isMainAgent(ctx)&&s.nativeSettings.ignored.length)notifyUI(ctx,`Freehand: invalid native preferences ignored (${s.nativeSettings.ignored.join(", ")}); /freehand doctor`,"warning");
    if(isMainAgent(ctx)&&options.nativeSettings&&s.nativeSettings.status!=="native")notifyUI(ctx,"Freehand: native plugin settings unavailable; using scoped legacy preferences. /freehand doctor", "warning");
    if(!await activateSession(ctx,id,s))return;
    refreshStatus(ctx,s);
    if(isMainAgent(ctx)&&!s.uiPrefs?.quietStartup)notifyUI(ctx,`Freehand ${VERSION}: ${s.profile}; effort=${s.effortGrant?.ceiling??"off"}. /freehand`,"info");
  });
  function removeTemporaryTranscript(s:State) {
    const r=runtimes.get(s);
    if(r?.path&&r.pathKind==="temp"){try{const dir=dirname(r.path);if(basename(dirname(dir))==="omp-freehand")rmSync(dir,{recursive:true,force:true});else unlinkSync(r.path);}catch{/* best effort: temp cleanup */}}
  }
  // Re-resolve the session's preset when its model, the agent/model rules, or
  // a session preset changed. Returns true when the base prompt must be rebuilt.
  async function retarget(ctx:any,force=false,quiet=false):Promise<boolean> {
    const id=ctx?.sessionManager?.getSessionId?.();
    if(!id)return false;
    const s=get(ctx);
    if(!s){
      const stock=isolatedSessions.get(id);
      if(!stock)return false;
      const {snapshot}=stock;
      const target=targetPreset(ctx,snapshot?.preferences),preset=target.preset;
      if(preset==="stock"){stock.target=target;return false;}
      // Stock → Freehand: drop the isolation records, then start as a fresh session.
      try { await native.clear(ctx); } catch { /* overrides die with the session */ }
      isolatedSessions.delete(id);
      const next=newState();
      next.nativeSettings=snapshot;next.uiPrefs=effectiveUi(snapshot?.preferences??{});setActivePreset(next,target);
      if(!await activateSession(ctx,id,next)){await isolateSession(ctx,id,snapshot,target);return false;}
      if(!quiet)notifyUI(ctx,`Freehand: preset ${preset} (${target.source}) for ${modelKey(ctx)??"this model"}.`,"info");
      return true;
    }
    const target=targetPreset(ctx,s.nativeSettings?.preferences),preset=target.preset;
    const exact=target.source==="role-config"||target.source==="model-config";
    if(!force&&preset===s.preset&&target.source===s.presetSource&&(!exact||target.rule===s.presetRule)){s.presetRule=target.rule;return false;}
    if(preset==="stock"){
      // Freehand → stock: restore the native tool selection and every override.
      try{discardTranscript(s);}catch{/* temporary transcript cleanup is best effort */}
      await apply(s,"off");
      await clearNative(s,ctx);
      removeTemporaryTranscript(s);
      resetUI(ctx,s);
      states.delete(id);sessionAgents.delete(id);runtimes.delete(s);
      await isolateSession(ctx,id,s.nativeSettings,target);
      if(!quiet)notifyUI(ctx,`Freehand: stock OMP (${target.source}) for ${modelKey(ctx)??"this model"}.`,"info");
      return true;
    }
    setActivePreset(s,target);
    let saved:SavedProfile|null=null;
    try {saved=readProfile(s.profileLocation?.path??null);} catch { /* keep the model scope only */ }
    s.savedScope=saved?.onlyModel?saved:undefined;
    await restoreProfile(s,ctx,saved);
    if(!quiet)notifyUI(ctx,`Freehand: preset ${preset} (${target.source}) for ${modelKey(ctx)??"this model"}: ${s.profile}.`,"info");
    return true;
  }
  // Sessions whose next prompt must be rebuilt after a command switched presets.
  const rebuildNext=new Set<string>();
  // Force one base-prompt rebuild so the prompt matches the current overrides.
  async function rebuiltPrompt(ctx:any,current:unknown):Promise<string[]|undefined> {
    if(typeof ctx?.hideSkill!=="function"||typeof ctx?.unhideSkill!=="function"||typeof ctx?.getSystemPrompt!=="function")return undefined;
    try {
      await ctx.hideSkill("__freehand_noop__");
      await ctx.unhideSkill("__freehand_noop__");
      const rebuilt=await ctx.getSystemPrompt();
      const next=Array.isArray(rebuilt)?rebuilt:[rebuilt];
      const previous=Array.isArray(current)?current:[current];
      return next.length!==previous.length||next.some((block,index)=>block!==previous[index])?next:undefined;
    } catch { return undefined; }
  }
  function observeCleanupOpportunity(s: State, actionable: boolean) {
    if(!actionable||s.editsPaused){s.cleanupOpportunityOpen=false;return;}
    if(s.cleanupOpportunityOpen)return;
    s.cleanupOpportunityOpen=true;
    const perf=s.perf??={promptHits:0,promptMisses:0,promptBypasses:0,contextScans:0,contextMessages:0,branchEntries:0};
    perf.missedOpportunities=(perf.missedOpportunities??0)+1;
  }
  type HookCtx = { cwd?: string; agent?: { kind?: string }; model?: { provider?: string; id?: string; api?: string; cost?: { input?: number; cacheRead?: number; cacheWrite?: number } }; localProtocolOptions?: NativeContext["localProtocolOptions"]; sessionManager: { getSessionId?(): string | null; getBranch(): unknown[]; getHeader?(): { timestamp?: unknown } | null } };
  function clearTransient(ctx: HookCtx) { const s=get(ctx); if(s) { const prev=runtimes.get(s);runtimes.set(s,{path:prev?.path,pathKind:prev?.pathKind,localUrl:prev?.localUrl});s.interventionCounts=undefined;try{discardTranscript(s);}catch{/* temporary file may need manual cleanup */} s.active=[];s.assistantRows=undefined;s.assistantGrant=undefined;s.assistantDiagnostics=undefined;s.assistantReplay=undefined;s.assistantRecovery=undefined;s.assistantApplied=0;s.layout=undefined;s.ambiguousIds=undefined;s.editedIds=undefined; s.samples=[]; s.observedTurns=0; s.telemetryPrepared=0; s.lastFooter=undefined; s.coldCachePending=undefined; s.cleanupOpportunityOpen=false; s.lastAlertKey=undefined; s.catalog=[]; s.promptReport=undefined; s.promptCache=undefined; s.effortGrant=undefined; resetUI(ctx,s); refreshStatus(ctx,s);}else if(isMainAgent(ctx))clearUI(ctx); }
  for(const name of ["ttsr_triggered","todo_reminder","auto_compaction_start","auto_retry_start"] as const) {
    pi.on(name, (event:{reason?:unknown},ctx) => {
      const s=get(ctx);if(!s||s.profile==="off")return;
      const counts=s.interventionCounts??={};
      counts[name]=(counts[name]??0)+1;
      if(name==="auto_compaction_start") {
        const rec=reclaimableSummary(s);
        observeCleanupOpportunity(s,!s.editsPaused&&rec.eligibleCount>0&&rec.reclaimableChars>=2000);
      }
    });
  }
  // compaction=last-resort is enforced by session-only native overrides
  // (compaction.thresholdPercent and compaction.idleEnabled) in syncNative().
  // There is no pre-compact veto and no auto-compaction reason correlation.
  pi.on("session_clear", (_event,ctx) => {completionCheck.clear(ctx);clearTransient(ctx);});
  pi.on("session_switch", (_event,ctx) => {completionCheck.clear(ctx);clearTransient(ctx);});
  pi.on("session_branch", (_event,ctx) => {completionCheck.clear(ctx);clearTransient(ctx);});
  pi.on("session_tree", (_event,ctx) => {completionCheck.clear(ctx);clearTransient(ctx);});
  // Observe successful compaction. The only pre-compact hook is the opt-in
  // compaction=last-resort deferral above; no nested compaction from a tool.
  pi.on("session_compact", (_event,ctx) => {
    const s=get(ctx);
    if(!s) return;
    s.active=[];s.assistantRows=undefined;s.assistantDiagnostics=undefined;s.assistantReplay=undefined;s.assistantApplied=0;s.layout=undefined;s.ambiguousIds=undefined;s.editedIds=undefined;s.cleanupOpportunityOpen=false;
    resetFreehandReminderState(reminderState(s), "all", Date.now());
    rt(s).reminderBatch = undefined;
    s.lastFooter=undefined;
    s.coldCachePending=undefined;
    s.lastAlertKey=undefined;
    try {discardTranscript(s);} catch {notifyUI(ctx,"Freehand: temporary transcript cleanup failed; discard it before exporting again.","warning");}
    // Preserve model-specific effort, profile, catalog, usage, and branch journal.
  });
  pi.on("agent_view_changed", (event, ctx) => { const s = get(ctx); if (!s) return; if (event?.agentId) { resetUI(ctx, s); return; } refreshStatus(ctx, s); });
  pi.on("session_shutdown", async (_event,ctx) => {
    const id=ctx.sessionManager.getSessionId();
    const s=get(ctx);
    completionCheck.clear(ctx);
    if(!s) {
      if(isolatedSessions.delete(id)) {
        sessionPresets.delete(id);rebuildNext.delete(id);
        try { await native.clear(ctx); } catch { /* overrides die with the session */ }
      }
      return;
    }
    // Restore every session-only native override this session applied.
    await clearNative(s,ctx);
    try {discardTranscript(s);} catch { /* unexpected filesystem failure may leave a temporary file */ }
    // Native artifacts persist across resume.
    removeTemporaryTranscript(s);
    resetUI(ctx,s);
    states.delete(id);
    sessionAgents.delete(id);
    isolatedSessions.delete(id);
    sessionPresets.delete(id);rebuildNext.delete(id);
  });
  // The user enables this per session; the check is the only model-facing
  // effect, and only after an explicit confirmation of the exact argv.
  pi.on("session_stop", async (event,ctx) => completionCheck.onStop(event as any,ctx as any,typeof (pi as any).exec==="function"?(pi as any).exec:undefined as any));
  function fileStat(path:string):{size:number;mtimeMs:number}|null {
    try {const stat=lstatSync(path);return stat.isFile()&&!stat.isSymbolicLink()?{size:stat.size,mtimeMs:stat.mtimeMs}:null;} catch {return null;}
  }
  // ---- Freehand transcript transactions, measurements, and recovery -------
  // One native session owns every transaction. A transaction is one branch
  // entry carrying both the forward overlay and its exact inverse.
  function transactionOwner(ctx:any):string|undefined {
    const id=ctx?.sessionManager?.getSessionId?.();
    return typeof id==="string"&&id.length? id : undefined;
  }
  function branchMessages(branch:readonly any[]):any[] {
    return branch.filter((entry:any)=>entry?.type==="message").map((entry:any)=>entry.message);
  }
  // The same raw messages feed every visible projection. Never project from an
  // already-projected array: before and after must differ only by the overlay.
  function rawMessagesFor(s:State,ctx:HookCtx):any[] {
    const r=rt(s);
    if(Array.isArray(r.raw))return r.raw.slice();
    if(Array.isArray(r.written))return r.written.slice();
    return branchMessages(ctx.sessionManager.getBranch());
  }
  // One tool-result overlay helper for the context hook and for measurements.
  function applyToolOverlay(input:any[],edits:Map<string,string>,ambiguous?:ReadonlySet<string>):any[] {
    if(!edits.size)return input;
    return input.map(m=>{
      if(!isResult(m)||ASSISTANT_ID.test(m.toolCallId)||!textOnly(m)||!edits.has(m.toolCallId)||ambiguous?.has(m.toolCallId))return m;
      return {...m,content:[{type:"text" as const,text:edits.get(m.toolCallId)!}]};
    });
  }
  function projectVisible(raw:readonly any[],branch:readonly any[],edits:Map<string,string>,ambiguous?:ReadonlySet<string>):any[] {
    return applyToolOverlay(applyStructural(raw.slice(),branch,readStructural(branch)),edits,ambiguous);
  }
  function measureTransaction(s:State,ctx:any,raw:readonly any[],beforeBranch:readonly any[],afterBranch:readonly any[],editsBefore:Map<string,string>,editsAfter:Map<string,string>,source:string,id?:string):ContextEditMeasurement&{transactionId?:string;source?:string;at?:number} {
    const before=projectVisible(raw,beforeBranch,editsBefore,s.ambiguousIds);
    const after=projectVisible(raw,afterBranch,editsAfter,s.ambiguousIds);
    return {projection:measureContextEdit(before,after),beforeRequest:latestRecordedRequest(ctx),...(id?{transactionId:id}:{}),source,at:Date.now()};
  }
  // Stage one transaction, measure it against the same raw messages under the
  // pre/post overlays, then append exactly one durable entry. Nothing is written
  // before the measurement succeeds.
  async function stageAndAppendTransaction(s:State,ctx:any,res:Pick<AdoptResult,"journal"|"revert">,raw:readonly any[],source:string):Promise<{id:string;measurement:ContextEditMeasurement&{transactionId?:string;source?:string;at?:number}}> {
    const owner=transactionOwner(ctx);
    if(!owner)throw new Error("Native session identity is unavailable; no transaction was recorded.");
    const beforeBranch=ctx.sessionManager.getBranch();
    const editsBefore=readEdits(beforeBranch);
    const tx=stageTranscriptTransaction(owner,res);
    const afterBranch=[...beforeBranch,{type:"custom",customType:tx.entry.entryType,data:tx.entry.payload}];
    const measurement=measureTransaction(s,ctx,raw,beforeBranch,afterBranch,editsBefore,readEdits(afterBranch),source,tx.id);
    await pi.appendEntry(tx.entry.entryType,tx.entry.payload);
    const r=rt(s);
    r.pendingTransaction={owner,id:tx.id};
    r.lastMeasurement=measurement;
    return {id:tx.id,measurement};
  }
  // Positive native evidence only: a later tool result or a successful assistant
  // response. Settling is a status marker and never changes the visible overlay.
  async function settleTransaction(s:State,ctx:any):Promise<boolean> {
    const r=rt(s);
    const pending=r.pendingTransaction;
    if(!pending)return false;
    const owner=transactionOwner(ctx);
    if(owner!==pending.owner){r.pendingTransaction=undefined;return false;}
    let recovery;
    try {recovery=transcriptRecovery(ctx.sessionManager.getBranch(),pending.owner);} catch {return false;}
    if(!recovery||recovery.id!==pending.id||recovery.status!=="pending"){r.pendingTransaction=undefined;return false;}
    try {
      const entry=settleTranscriptTransaction(pending.owner,pending.id);
      await pi.appendEntry(entry.entryType,entry.payload);
      r.pendingTransaction=undefined;
      return true;
    } catch(e) {
      r.status=`transcript transaction settle failed: ${String(e)}`;
      r.pendingTransaction=undefined;
      return false;
    }
  }
  // Only the one latest exact same-session pending transaction may be undone
  // automatically. No Freehand retry follows a provider rejection.
  async function rollbackLatestTransaction(s:State,ctx:any,reason:string):Promise<boolean> {
    const r=rt(s);
    const pending=r.pendingTransaction;
    if(!pending)return false;
    const owner=transactionOwner(ctx);
    if(owner!==pending.owner){r.pendingTransaction=undefined;return false;}
    let recovery;
    try {recovery=transcriptRecovery(ctx.sessionManager.getBranch(),pending.owner);} catch {return false;}
    if(!recovery||recovery.id!==pending.id||recovery.status!=="pending"){r.pendingTransaction=undefined;return false;}
    const entry=rollbackTranscriptTransaction(pending.owner,recovery);
    if(!entry){r.pendingTransaction=undefined;r.status="transcript transaction rollback unavailable; review /freehand transcript rollback";return false;}
    try {
      await pi.appendEntry(entry.entryType,entry.payload);
      r.pendingTransaction=undefined;r.deferred=false;
      r.status=`transcript edit reverted: provider rejected the request (${reason})`;
      return true;
    } catch(e) {
      r.status=`transcript edit revert failed: ${String(e)}`;
      return false;
    }
  }
  // afterRequest is set only once a later assistant response is actually
  // recorded on the active branch. The before response is never substituted.
  function refreshMeasurement(s:State,ctx:any) {
    const measurement=rt(s).lastMeasurement;
    if(!measurement||measurement.afterRequest)return;
    const latest:RecordedRequest=latestRecordedRequest(ctx);
    if(latest.status!=="recorded"||!latest.entryId)return;
    const before=measurement.beforeRequest;
    if(before?.status==="recorded"&&before.entryId!==null&&before.entryId===latest.entryId)return;
    if(before?.status==="unavailable")return;
    measurement.afterRequest=latest;
  }
  // Resume/start: read persisted transactions but never roll one back. Pending
  // or review-only edits are reported for an explicit user decision.
  function reviewRecoveredTransaction(s:State,ctx:any) {
    const r=rt(s);
    if(r.recoveryChecked)return;
    r.recoveryChecked=true;
    if(!isMainAgent(ctx))return;
    const owner=transactionOwner(ctx);
    if(!owner)return;
    let recovery;
    try {recovery=transcriptRecovery(ctx.sessionManager.getBranch(),owner);} catch {return;}
    if(!recovery)return;
    if(recovery.status==="pending")notifyUI(ctx,`Freehand: transcript transaction ${recovery.id} is persisted but unproven. No automatic rollback was performed. Review it with /freehand transcript rollback.`,"warning");
    else if(recovery.status==="review-only")notifyUI(ctx,`Freehand: transcript transaction ${recovery.id} is review-only (${recovery.reason??"not reversible here"}). No automatic change was made; review the branch before using /freehand transcript rollback.`,"warning");
  }
  // ---- User-invoked commands ----------------------------------------------
  function transcriptCommandGuard(s:State,ctx:any,needsEditor:boolean):string|undefined {
    if(s.profile==="off")return "Freehand is off for this session; transcript editing is unavailable.";
    if(s.transcriptBusy)return "A transcript operation is already in progress; nothing changed.";
    if(s.editsPaused)return "Context edits are paused. Run /freehand edits resume before editing the transcript.";
    if(needsEditor&&typeof ctx.ui?.editor!=="function")return "This host has no transcript editor (ctx.ui.editor). Use native OMP editing or freehand_context transcript_export/transcript_apply instead.";
    return undefined;
  }
  // Prefill and validate against the current document. A file-based session is
  // refreshed first; tool-only sessions still get an in-memory document.
  async function editableTranscriptDoc(s:State,ctx:any):Promise<{doc:TranscriptDoc;raw:any[];file:boolean}> {
    const r=rt(s);
    const branch=ctx.sessionManager.getBranch();
    const raw=rawMessagesFor(s,ctx);
    if((s.contextAccess??"tool")!=="tool"){
      if(r.deferred)throw new Error("a cache-aware transcript edit is deferred; apply it before editing the transcript");
      await writeTranscript(s,ctx,raw);
      if(!r.path||!r.lastDoc)throw new Error("the transcript file is unavailable in this session");
      return {doc:r.lastDoc,raw,file:true};
    }
    return {doc:buildTranscript(raw,branch,readEdits(branch),readStructural(branch),s.transcriptScope??"safe",{cache:r.buildCache}),raw,file:false};
  }
  function transcriptFileStillCurrent(r:FileRuntime):boolean {
    if(!r.path||!r.writtenStat)return true;
    const stat=fileStat(r.path);
    return !!stat&&stat.size===r.writtenStat.size&&Math.abs(stat.mtimeMs-r.writtenStat.mtimeMs)<1;
  }
  function transcriptChangeSummary(res:AdoptResult):string {
    const changes=res.changes;
    if(!changes)return `${res.journal.length} journal record(s)`;
    const parts:string[]=[];
    if(changes.toolEdits.length)parts.push(`${changes.toolEdits.length} tool result(s)`);
    if(changes.omitGroups.length)parts.push(`omit ${changes.omitGroups.length} group(s)`);
    if(changes.restoreGroups.length)parts.push(`restore ${changes.restoreGroups.length} group(s)`);
    if(changes.notesChanged)parts.push(`${changes.notes?.length??0} note(s)`);
    if(changes.textEdits?.length)parts.push(`${changes.textEdits.length} text edit(s)`);
    return parts.join(", ")||"one overlay change";
  }
  async function applyTranscriptCommand(s:State,ctx:any,res:AdoptResult,raw:any[],file:boolean,label:string):Promise<void> {
    const {id}=await stageAndAppendTransaction(s,ctx,res,raw,"user");
    let warning="";
    if(file){
      try {await writeTranscript(s,ctx,raw);}
      catch(e) {warning=` The transcript file could not be rewritten: ${String(e)}.`;}
    }
    notifyUI(ctx,`${label} applied as one reversible transaction (${id}).${warning}`,"info");
  }
  async function transcriptEditCommand(s:State,ctx:any):Promise<unknown> {
    const guard=transcriptCommandGuard(s,ctx,true);
    if(guard)return notifyUI(ctx,guard,"warning");
    const r=rt(s);
    let prepared;
    try {prepared=await editableTranscriptDoc(s,ctx);}
    catch(e) {return notifyUI(ctx,`Transcript edit unavailable: ${String(e)}`,"warning");}
    const prefill=JSON.stringify(prepared.doc,null,2);
    let text;
    try {text=await ctx.ui.editor("Freehand transcript (JSON)",prefill);}
    catch(e) {return notifyUI(ctx,`Transcript editor failed: ${String(e)}. Nothing changed.`,"warning");}
    if(text===undefined||text===null)return notifyUI(ctx,"Transcript edit cancelled; no changes.","info");
    if(text===prefill)return notifyUI(ctx,"Transcript unchanged; no transaction recorded.","info");
    if(!transcriptFileStillCurrent(r))return notifyUI(ctx,"The transcript file changed while the editor was open; nothing was applied. Re-run /freehand transcript edit.","warning");
    const branch=ctx.sessionManager.getBranch();
    let res:AdoptResult;
    try {res=prepareTranscriptEdit({text:String(text),lastDoc:prepared.doc,scope:s.transcriptScope??"safe",branch,edits:readEdits(branch)});}
    catch(e) {return notifyUI(ctx,`Transcript edit rejected: ${String(e)}. Nothing changed.`,"warning");}
    if(res.status!=="changed")return notifyUI(ctx,`Transcript edit ${res.status}${res.reason?`: ${res.reason}`:""}. Nothing recorded.`,res.status==="rejected"?"warning":"info");
    if(!await confirmUI(ctx,"Apply transcript edit",`${transcriptChangeSummary(res)}.\n\nApply this as one reversible transaction for subsequent requests? Original history stays unchanged.`))return notifyUI(ctx,"Transcript edit cancelled; no changes.","info");
    try {await applyTranscriptCommand(s,ctx,res,prepared.raw,prepared.file,"Transcript edit");}
    catch(e) {return notifyUI(ctx,`Transcript edit rejected: ${String(e)}. Nothing changed.`,"warning");}
  }
  function transcriptGroupChoices(doc:TranscriptDoc):{id:string;label:string}[] {
    const groups=new Map<string,{entries:number;chars:number}>();
    for(const entry of doc.entries){
      if(entry.role==="note")continue;
      const group=groups.get(entry.group)??{entries:0,chars:0};
      group.entries++;
      group.chars+=(entry.text??"").length;
      groups.set(entry.group,group);
    }
    return [...groups].map(([id,group])=>({id,label:`${id} — ${group.entries} entry(s), ${group.chars} chars`}));
  }
  async function pickTranscriptGroup(ctx:any,title:string,choices:{id:string;label:string}[]):Promise<string|undefined> {
    if(uiAvailable(ctx)&&typeof ctx.ui.select==="function"){
      const picked=await choose(ctx,title,choices.map(choice=>choice.label));
      return choices.find(choice=>choice.label===picked)?.id;
    }
    if(typeof ctx.ui?.input!=="function")return undefined;
    const typed=await ctx.ui.input(title,"Exact group ID");
    const id=typeof typed==="string"?typed.trim():"";
    if(!id)return undefined;
    if(choices.length&&!choices.some(choice=>choice.id===id)){
      notifyUI(ctx,`${id} is not one of the listed group IDs. Nothing changed.`,"warning");
      return undefined;
    }
    return id;
  }
  async function transcriptRangeSummary(ctx:any,first:string,last:string):Promise<string|undefined> {
    const title=`Summary replacing ${first} … ${last}`;
    if(typeof ctx.ui?.editor==="function"){
      const text=await ctx.ui.editor(title,"");
      return typeof text==="string"&&text.trim()?text.trim():undefined;
    }
    if(typeof ctx.ui?.input==="function"){
      const text=await ctx.ui.input(title,"A shorter faithful summary");
      return typeof text==="string"&&text.trim()?text.trim():undefined;
    }
    return undefined;
  }
  async function transcriptRangeCommand(s:State,ctx:any,argsText:string):Promise<unknown> {
    const guard=transcriptCommandGuard(s,ctx,false);
    if(guard)return notifyUI(ctx,guard,"warning");
    if(typeof ctx.ui?.editor!=="function"&&typeof ctx.ui?.input!=="function")return notifyUI(ctx,"A transcript range needs an editor or text input for its summary; none is available in this host.","warning");
    const args=argsText.trim();
    let prepared;
    try {prepared=await editableTranscriptDoc(s,ctx);}
    catch(e) {return notifyUI(ctx,`Transcript range unavailable: ${String(e)}`,"warning");}
    const branch=ctx.sessionManager.getBranch();
    const choices=transcriptGroupChoices(prepared.doc);
    let first:string|undefined,last:string|undefined;
    if(args){
      const parts=args.split(/\s+/);
      if(parts.length!==2)return notifyUI(ctx,"Usage: /freehand transcript range <firstGroup> <lastGroup>. Exact group IDs only.","warning");
      [first,last]=parts;
      const known=new Set(choices.map(choice=>choice.id));
      for(const id of [first,last]){
        if(!known.has(id))return notifyUI(ctx,`Group ${id} is not an exact group ID in the current transcript. Nothing changed.`,"warning");
      }
    }else{
      if(!choices.length)return notifyUI(ctx,"No active transcript groups are available. Run a normal request first, or supply two exact group IDs.","warning");
      first=await pickTranscriptGroup(ctx,"First group to summarize",choices);
      if(!first)return notifyUI(ctx,"Transcript range cancelled; no changes.","info");
      last=await pickTranscriptGroup(ctx,"Last group to summarize",choices);
      if(!last)return notifyUI(ctx,"Transcript range cancelled; no changes.","info");
    }
    const summary=await transcriptRangeSummary(ctx,first,last);
    if(!summary)return notifyUI(ctx,"Transcript range cancelled; no summary was recorded.","info");
    let res:AdoptResult;
    try {res=prepareTranscriptRange({lastDoc:prepared.doc,scope:s.transcriptScope??"safe",branch,edits:readEdits(branch),firstGroup:first,lastGroup:last,summary});}
    catch(e) {return notifyUI(ctx,`Transcript range rejected: ${String(e)}. Nothing changed.`,"warning");}
    if(res.status!=="changed")return notifyUI(ctx,`Transcript range ${res.status}${res.reason?`: ${res.reason}`:""}. Nothing recorded.`,res.status==="rejected"?"warning":"info");
    if(!await confirmUI(ctx,"Summarize transcript range",`Replace ${first} … ${last} with one reversible note?\n\n${summary}\n\n${transcriptChangeSummary(res)}. Original history stays unchanged.`))return notifyUI(ctx,"Transcript range cancelled; no changes.","info");
    try {await applyTranscriptCommand(s,ctx,res,prepared.raw,prepared.file,`Transcript range ${first} … ${last}`);}
    catch(e) {return notifyUI(ctx,`Transcript range rejected: ${String(e)}. Nothing changed.`,"warning");}
  }
  async function transcriptRollbackCommand(s:State,ctx:any):Promise<unknown> {
    if(s.profile==="off")return notifyUI(ctx,"Freehand is off for this session; there is no transcript transaction to roll back.","warning");
    if(s.transcriptBusy)return notifyUI(ctx,"A transcript operation is already in progress; nothing changed.","warning");
    const owner=transactionOwner(ctx);
    if(!owner)return notifyUI(ctx,"Native session identity is unavailable; no transaction can be rolled back.","warning");
    let recovery;
    try {recovery=transcriptRecovery(ctx.sessionManager.getBranch(),owner);}
    catch(e) {return notifyUI(ctx,`Transcript recovery failed: ${String(e)}. Nothing changed.`,"warning");}
    if(!recovery)return notifyUI(ctx,"No Freehand transcript transaction is on the active branch. Nothing changed.","info");
    if(recovery.status==="review-only")return notifyUI(ctx,`Transaction ${recovery.id} is review-only (${recovery.reason??"not reversible here"}). No automatic rollback is offered; review the branch manually.`,"warning");
    const preview=`Status: ${recovery.status}\nTransaction: ${recovery.id}\n\nRecorded inverse:\n${JSON.stringify(recovery.inverse,null,2)}`;
    if(!await confirmUI(ctx,"Roll back transcript transaction",`${preview}\n\nAppend this exact inverse? Original history stays unchanged.`))return notifyUI(ctx,"Transcript rollback cancelled; no changes.","info");
    const entry=rollbackTranscriptTransaction(owner,recovery);
    if(!entry)return notifyUI(ctx,"That transaction is stale or was already rolled back in this process; nothing changed.","warning");
    try {await pi.appendEntry(entry.entryType,entry.payload);}
    catch(e) {return notifyUI(ctx,`Transcript rollback failed: ${String(e)}. Nothing changed.`,"warning");}
    const r=rt(s);
    if(r.pendingTransaction?.id===recovery.id)r.pendingTransaction=undefined;
    r.deferred=false;
    if((s.contextAccess??"tool")!=="tool"&&r.path){
      try {await writeTranscript(s,ctx,rawMessagesFor(s,ctx));}
      catch(e) {return notifyUI(ctx,`Transaction ${recovery.id} was rolled back, but the transcript file could not be rewritten: ${String(e)}.`,"warning");}
    }
    return notifyUI(ctx,`Transcript transaction ${recovery.id} rolled back exactly; the recorded inverse is now active.`,"info");
  }
  async function meterDetailsCommand(s:State|undefined,ctx:any):Promise<unknown> {
    if(s)refreshMeasurement(s,ctx);
    return notifyUI(ctx,JSON.stringify(await meterDetails(ctx,s?rt(s).lastMeasurement:undefined),null,2),"info");
  }
  async function completionCommand(ctx:any,rawArgs:string):Promise<unknown> {
    if(!isMainAgent(ctx))return notifyUI(ctx,"The completion check is main-session only; nothing changed.","warning");
    const rest=rawArgs.replace(/^completion\b/i,"").trim();
    const lower=rest.toLowerCase();
    if(!rest){
      const command=completionCheck.get(ctx);
      return notifyUI(ctx,JSON.stringify({enabled:!!command,command,sessionOnly:true,scope:"Main session only. Default off. Set with an explicit confirmation of the exact argv. Never saved to Freehand settings, profiles, prompts or model configuration."},null,2),"info");
    }
    if(lower==="off"){
      completionCheck.clear(ctx);
      return notifyUI(ctx,"Completion check off for this session; no validator will run on stop.","info");
    }
    if(lower==="set"||lower.startsWith("set ")){
      if(lower==="set")return notifyUI(ctx,'Usage: /freehand completion set ["command","arg",…]. The value is a JSON array of strings.','warning');
      let command;
      try {command=parseCompletionCommand(rest.slice(4).trim());}
      catch(e) {return notifyUI(ctx,`Completion check unchanged: ${String(e)}`,"warning");}
      const argv=[command.command,...command.args];
      if(!await confirmUI(ctx,"Enable completion check",`Enable this exact argv for this session only?\n\n${JSON.stringify(argv)}\n\nIt runs directly with no shell when the main agent stops. It is never saved and never enters Freehand's prompt or model configuration.`))return notifyUI(ctx,"Completion check unchanged; nothing was enabled.","info");
      try {completionCheck.set(ctx,command);}
      catch(e) {return notifyUI(ctx,`Completion check unchanged: ${String(e)}`,"warning");}
      return notifyUI(ctx,`Completion check enabled for this session only: ${JSON.stringify(argv)}`,"info");
    }
    return notifyUI(ctx,"Usage: /freehand completion | completion set <JSON argv> | completion off","warning");
  }
  async function imageAttachCommand(ctx:any,rawArgs:string):Promise<unknown> {
    let pathText=rawArgs.replace(/^image attach\b/i,"").trim();
    if(!pathText){
      if(typeof ctx.ui?.input!=="function")return notifyUI(ctx,"Image attach needs a path, and interactive input is unavailable. Use the native composer's image paste instead.","warning");
      const typed=await ctx.ui.input("Image path","Path to the image file");
      pathText=typeof typed==="string"?typed.trim():"";
      if(!pathText)return notifyUI(ctx,"No image path was given; nothing attached.","info");
    }
    if(!await confirmUI(ctx,"Attach image through the native composer",`Paste this exact path into the OMP composer as an image attachment?\n\n${pathText}\n\nFreehand will not read the file, attach it as a model message, or change provider budgets.`))return notifyUI(ctx,"Image attach cancelled; nothing changed.","info");
    if(ctx.ui?.supportsEditor!==true||typeof ctx.ui.pasteToEditor!=="function")return notifyUI(ctx,"This host does not expose the native composer paste API (ctx.ui.supportsEditor === true and ctx.ui.pasteToEditor). Use the native image paste/composer attachment instead; Freehand did not read or attach the file.","warning");
    try {
      await ctx.ui.pasteToEditor(pathText);
      return notifyUI(ctx,`Image path pasted into the native OMP composer: ${pathText}. OMP owns loading, attachment and provider budgets.`,"info");
    } catch(e) {
      return notifyUI(ctx,`The native composer did not accept the image path: ${String(e)}. Freehand did not read the file.`,"warning");
    }
  }
  // Resolve the transcript location once per session: the native local:// root
  // when the session has an artifacts dir, else the old temp fallback.
  async function ensureTranscriptPath(s:State,ctx:HookCtx) {
    const r=rt(s);
    if(r.path)return;
    const location=await native.resolveTranscript(ctx,ctx.sessionManager.getSessionId?.()??"session");
    r.path=location.path;r.pathKind=location.location;r.localUrl=location.location==="native"?location.address:null;
  }
  // Adopt edits made to the transcript file since it was last written. Accepted
  // edits are journaled (reversible, persistent); rejections are reported only.
  async function adoptPending(s:State,ctx:HookCtx) {
    const r=rt(s);
    if(s.contextAccess==="tool"||s.editsPaused||!r.path||!r.lastDoc)return;
    const stat=fileStat(r.path);
    // The stat fast path skips read+parse+hash while the file is exactly the
    // plugin's own last write; adoptedStat makes repeated tool_result calls
    // idempotent after an external edit was already journaled.
    const sameAdopted=!!stat&&!!r.adoptedStat&&stat.size===r.adoptedStat.size&&Math.abs(stat.mtimeMs-r.adoptedStat.mtimeMs)<1;
    const sameWritten=!!stat&&!!r.writtenStat&&stat.size===r.writtenStat.size&&Math.abs(stat.mtimeMs-r.writtenStat.mtimeMs)<1;
    if(sameAdopted||sameWritten)return;
    const branch=ctx.sessionManager.getBranch();
    try {
      const res=adoptTranscript({path:r.path,lastDoc:r.lastDoc,scope:s.transcriptScope??"safe",branch,edits:readEdits(branch),writtenStat:r.writtenStat});
      if(res.status==="rejected"){r.deferred=false;r.status=`transcript edit rejected: ${res.reason??"invalid edit"}`;}
      else {
        const note=res.ignored?.length?`kept ${res.ignored.length} result(s) unchanged (edit would not be shorter)`:null;
        if(res.status==="changed"){
          // cache-aware: defer an edit whose cache rebuild does not pay back within the
          // expected remaining requests. The model's file content stays untouched.
          if(s.editTiming==="cache-aware"&&res.changes){
            const decision=cacheEditDecision({doc:r.lastDoc,changes:res.changes,model:modelKey(ctx),lastModel:r.lastRequestModel??null,lastRequestAt:r.lastRequestAt,now:Date.now(),inputCost:ctx.model?.cost?.input,cacheReadCost:ctx.model?.cost?.cacheRead,cacheWriteCost:ctx.model?.cost?.cacheWrite,requestsSoFar:countRecordedRequests(branch)});
            if(!decision.apply){
              r.deferred=true;
              const calls=Number.isFinite(decision.breakEvenCalls)?Math.ceil(decision.breakEvenCalls):"∞";
              r.status=`transcript edit deferred (cache, ~${calls} calls to break even)`;
              return;
            }
          }
          r.deferred=false;
          await stageAndAppendTransaction(s,ctx,res,rawMessagesFor(s,ctx),"file");
          r.status=`transcript edit applied${note?`; ${note}`:""}`;
        }
        else {r.deferred=false;if(note)r.status=`transcript edit: ${note}`;}
      }
      if(stat)r.adoptedStat=stat;
    } catch(e) {r.status=`transcript edit rejected: ${String(e)}`;if(stat)r.adoptedStat=stat;}
  }
  // replaced by the current state; the meter line carries the reason.
  async function writeTranscript(s:State,ctx:HookCtx,messages:unknown[]) {
    const r=rt(s);
    if(s.contextAccess==="tool")return;
    // A deferred cache-aware edit must keep the model's file content intact;
    // the next turn that passes the rule rewrites the complete document.
    if(r.deferred){r.written=messages;return;}
    await ensureTranscriptPath(s,ctx);
    if(!r.path)return;
    const branch=ctx.sessionManager.getBranch();
    const doc=buildTranscript(messages,branch,readEdits(branch),readStructural(branch),s.transcriptScope??"safe",{cache:r.buildCache});
    const current=fileStat(r.path);
    const unchangedSinceWrite=!!current&&!!r.writtenStat&&current.size===r.writtenStat.size&&Math.abs(current.mtimeMs-r.writtenStat.mtimeMs)<1;
    // Compare against the in-memory last hash; never re-read and hash the file.
    // The hash skip only applies while the file is still our own last write, so
    // a rejected external edit is rewritten back to the current state.
    writeTranscriptFile(r.path,doc,{previousHash:unchangedSinceWrite?r.lastDoc?.hash:undefined});
    r.lastDoc=doc;r.written=messages;
    r.writtenStat=fileStat(r.path)??undefined;
    r.adoptedStat=undefined;
  }

  // Track the in-flight native turn index for the meter. turn_start fires before
  // the turn's tool results; turn_end updates the fallback for hosts that omit it.
  pi.on("turn_start", (event,ctx) => {
    const s=get(ctx);
    if(!s) return;
    const r=rt(s);
    if(event.turnIndex===0){r.meterRun=(r.meterRun??0)+1;r.meterCache=undefined;resetFreehandReminderState(reminderState(s),"progress",Date.now());}
    if(typeof event.turnIndex==="number"&&Number.isFinite(event.turnIndex))r.activeTurn=event.turnIndex;
  });
  // Finalized assistant replies (verified upstream field: event.message),
  // observed ahead of tool dispatch: silent tool/thinking-only replies arm
  // progress reminders, visible text resets them, and tool-bearing replies
  // count as completed tool rounds. Only boolean presence is consumed; the
  // message content itself is never retained. Delivery is passive via the
  // next tool_result additionalContext only.
  pi.on("assistant_message", (event, ctx) => {
    const s = get(ctx);
    if (!s || s.profile === "off" || !isMainAgent(ctx)) return;
    const settings = reminderSettingsFor(s);
    if (settings.progressUpdates === "off" && settings.contextReminders === "off") return;
    const message = event.message;
    if (!message || message.role !== "assistant") return;
    if (message.stopReason === "error" || message.stopReason === "aborted") return;
    const content = message.content;
    const visible = Array.isArray(content) && content.some(part => part.type === "text" && part.text.trim().length > 0);
    // Paused context edits stop tool-round accrual; progress keeps counting.
    observeFreehandAssistantMessage(reminderState(s), { visible, toolRound: !s.editsPaused && hasToolCalls(message) }, Date.now());
  });
  pi.on("turn_end", async (event,ctx) => {
    const s=get(ctx);
    if (!s || s.profile === "off") return;
    const failed=event.message as any;
    if(s.assistantApplied&&failed?.role==="assistant"&&failed.stopReason==="error"&&typeof failed.errorMessage==="string"&&
      /conversation replay|history replay|replay.{0,80}(limit|invalid|reject|fail|error)|(?:invalid|missing|mismatch|modified).{0,80}(?:signature|thinking block|reasoning block|tool.call|previous.response)|(?:signature|thinking block|reasoning block|tool.call|previous.response).{0,80}(?:invalid|missing|mismatch|modified)/i.test(failed.errorMessage)){
      s.assistantGrant=undefined;s.assistantRows=undefined;s.assistantDiagnostics=undefined;s.assistantApplied=0;
      s.assistantRecovery="assistant-overlays-disabled-after-replay-like-error";
      notifyUI(ctx,"Freehand: replay-like provider error observed with assistant edits applied. Assistant overlays disabled for subsequent requests; saved edits retained. No automatic retry. If needed use /freehand edits pause and native context rollover.","warning");
    }
    const sample=sampleTurn(event);
    s.observedTurns++;
    s.samples.push(sample);
    if (s.samples.length>32) s.samples.shift();
    const fr=rt(s);
    const turnResults:unknown[]=Array.isArray(event.toolResults)?event.toolResults:[];
    const rejection=failed?.role==="assistant"&&failed.stopReason==="error"&&typeof failed.errorMessage==="string"?rejectionReason(failed.errorMessage):null;
    // A completed response is the latest request that warmed the cache, so its time
    // starts the warm window for this batch's adoption and for cleanup economics.
    if(!rejection&&failed?.role==="assistant"&&failed.stopReason!=="error"&&failed.stopReason!=="aborted"){fr.lastRequestAt=Date.now();fr.lastRequestModel=modelKey(ctx)??fr.lastRequestModel??null;}
    let reverted=false;
    if(rejection)reverted=await rollbackLatestTransaction(s,ctx,rejection);
    else if(failed?.role==="assistant"&&failed.stopReason!=="error"&&failed.stopReason!=="aborted")await settleTransaction(s,ctx);
    refreshMeasurement(s,ctx);
    if(reverted){
      const seen=fr.raw??fr.written??ctx.sessionManager.getBranch().filter((e:{type?:string;message?:unknown})=>e?.type==="message").map(e=>e.message);
      try {
        await writeTranscript(s,ctx,[...seen,...turnResults.filter(m=>m&&!seen.includes(m))]);
        fr.status=`transcript edit reverted: provider rejected the request (${rejection})`;
      } catch(e) {fr.status=`transcript edit reverted; transcript write failed: ${String(e)}`;}
    }
    if(s.contextAccess&&s.contextAccess!=="tool"&&!reverted){
      // Adopt the model's edits from this turn first, then rewrite the file so it
      // reflects them plus the new turn.
      await adoptPending(s,ctx);
      const seen=fr.raw??fr.written??ctx.sessionManager.getBranch().filter((e:{type?:string;message?:unknown})=>e?.type==="message").map(e=>e.message);
      try {await writeTranscript(s,ctx,[...seen,...[event.message,...turnResults].filter(m=>m&&!seen.includes(m))]);}
      catch(e) {fr.status=`transcript write failed: ${String(e)}`;}
    }
    if(typeof event.turnIndex==="number"&&Number.isFinite(event.turnIndex))fr.activeTurn=event.turnIndex;
    if(s.meter&&event.message?.role==="assistant"&&turnResults.length===0&&!hasToolCalls(event.message)){
      const turn=typeof event.turnIndex==="number"&&Number.isFinite(event.turnIndex)?event.turnIndex:fr.activeTurn??Math.max(0,s.observedTurns-1);
      fr.pendingMeter=fr.lastMeterObservedTurn!==s.observedTurns&&meterDue(s,fr,turn);
    }
    s.perf ??= { promptHits: 0, promptMisses: 0, promptBypasses: 0, contextScans: 0, contextMessages: 0, branchEntries: 0 };
    const rec = reclaimableSummary(s);
    s.perf.peakReclaimableChars = Math.max(s.perf.peakReclaimableChars ?? 0, rec.reclaimableChars);
    const { pressure, contextWindow } = await contextReading(ctx);
    if (pressure !== null) s.perf.peakContextPercent = Math.max(s.perf.peakContextPercent ?? 0, Number(pressure.toFixed(1)));
    const economics = cleanupEconomicsOf(ctx, s, rec, { cold: cacheColdNow(ctx, s), pressure });
    observeCleanupOpportunity(s, shouldAlertPulse(s, pressure, rec, !!s.coldCachePending, economics, contextWindow).triggered);
    refreshStatus(ctx,s);
    await refreshPulse(ctx,s);
  });
  // The tool-result hook runs before the next provider request. It returns passive
  // context, not a queued message. Report the previous completed turn explicitly.
  // Equal text within a batch is deduplicated by the host. No raw output is injected.
  // One batch = one assistant turn's tool results. The key carries every session
  // setting that changes what a batch delivers, so a telemetry, cue, pause or
  // pressure change inside one observed count still takes effect.
  const toolResultBatchKey = (s: State): string => {
    const r = rt(s);
    return [r.meterRun ?? 0, r.activeTurn ?? "", s.observedTurns, telemetryMode(s), s.uiPrefs?.telemetryInterval ?? "", s.uiPrefs?.pressureThreshold ?? "", s.cues ?? "", s.editsPaused ? 1 : 0].join("|");
  };
  pi.on("tool_result", async (event,ctx) => {
    const s=get(ctx);
    if(!s||s.profile==="off")return;
    if(event.toolName===TOOL||event.parentToolCallId){await settleTransaction(s,ctx);return;}
    // Claimed synchronously, before any await: concurrent sibling results of one
    // batch share the same in-flight delivery, including an undefined outcome.
    const batch=rt(s);
    const batchKey=toolResultBatchKey(s);
    if(batch.reminderBatch?.key===batchKey)return await batch.reminderBatch.result;
    const delivery=(async (): Promise<{additionalContext:string}|undefined> => {
      // A later tool result proves the request that carried the transaction was
      // accepted. Settle before this batch's own adoption can stage a new one.
      await settleTransaction(s,ctx);
      let existingText: string | undefined;
      let cleanupHint = false;
      let observation: PulseObservation | undefined;
      const getObservation = async () => observation ??= await observePulse(ctx, s, pulseOptions(ctx, s));
      let plan: ReminderPlan | undefined;
      let planComputed = false;
      const getPlan = () => { if (!planComputed) { plan = reminderPlan(ctx, s); planComputed = true; } return plan; };
      if (s.meter) {
        const r=rt(s);
        const turn=typeof r.activeTurn==="number"&&Number.isFinite(r.activeTurn)?r.activeTurn:s.observedTurns;
        if(!(r.meterCache&&r.meterCache.turn===turn)){
          if(!meterDue(s,r,turn)){r.meterCache={turn,text:null};}
          else {
            await adoptPending(s,ctx);
            const meterObservation = getPlan()?.contextMode === "adaptive" ? await getObservation() : undefined;
            const text=await meterLine(ctx,s,{turn:s.observedTurns+1,transcriptStatus:r.status,observation:meterObservation});
            r.status=null;r.meterCache={turn,text};r.lastMeterTurnIndex=turn;r.lastMeterObservedTurn=s.observedTurns+1;r.lastMeterRun=r.meterRun;s.telemetryPrepared++;
          }
        }
        existingText = r.meterCache?.text ?? undefined;
      } else {
        try {
          const count=s.observedTurns;
          if (s.autoTelemetry) {
            const skipped = s.lastFooter && s.lastFooter.turnCount!==count && count-s.lastFooter.turnCount<(s.uiPrefs?.telemetryInterval??8);
            if (!skipped) {
              if (!s.lastFooter || s.lastFooter.turnCount!==count) {
                const coldCache=!!s.coldCachePending;
                const meterOnly=s.cues==="off"&&!coldCache&&getPlan()?.contextMode!=="adaptive";
                const obs=meterOnly?undefined:await getObservation();
                const coldOpportunity=coldCache&&!!obs?.alert.triggered;
                const text=s.cues==="off"?await meterLine(ctx,s,{turn:count,observation:obs}):await footer(ctx,s,{observation:obs??await getObservation()});
                if (!s.lastFooter || s.lastFooter.turnCount!==count) {
                  s.lastFooter={turnCount:count,text};
                  rt(s).footerActionable=obs?.actionable??false;
                  s.telemetryPrepared++;
                  if(coldOpportunity)observeCleanupOpportunity(s,true);
                  if(coldCache)s.coldCachePending=false;
                }
              }
              existingText = s.lastFooter.text;
              cleanupHint = rt(s).footerActionable===true;
            }
          } else if (s.uiPrefs?.adaptiveTelemetry) {
            if (s.lastFooter && s.lastFooter.turnCount===count && s.lastAlertKey) {
              existingText = s.lastFooter.text;
              cleanupHint = rt(s).footerActionable===true;
            } else {
              const obs=await getObservation();
              const {rec,alert}=obs;
              if(!alert.triggered){s.lastAlertKey=undefined;}
              else {
                const alertKey=adaptiveAlertKeyOf(obs);
                if(s.lastAlertKey!==alertKey){
                  const text=await footer(ctx,s,{observation:obs});
                  if (!(s.lastFooter && s.lastFooter.turnCount===count && s.lastAlertKey)) {
                    s.lastFooter={turnCount:count,text};
                    rt(s).footerActionable=obs.actionable;
                    s.lastAlertKey=alertKey;
                    s.telemetryPrepared++;
                    if(alert.reason==="cold-cache")observeCleanupOpportunity(s,true);
                    s.coldCachePending=false;
                  }
                  existingText = s.lastFooter.text;
                  cleanupHint = rt(s).footerActionable===true;
                }
              }
            }
          }
        } catch { existingText = undefined; cleanupHint = false; }
      }
      const reminderText = await claimReminders(ctx, s, cleanupHint, batchKey, observation, getPlan());
      const combined = existingText && reminderText ? `${existingText}\n${reminderText}` : existingText ?? reminderText;
      return combined ? { additionalContext: combined } : undefined;
    })();
    batch.reminderBatch={key:batchKey,result:delivery};
    const outcome = await delivery;
    // An undefined outcome is shared only while in flight; it must not answer a
    // later call in the same batch key after pressure or the clock changed.
    if (outcome === undefined && batch.reminderBatch?.result === delivery) batch.reminderBatch = undefined;
    return outcome;
  });
  pi.on("context", (event,ctx) => {
    const s=get(ctx);
    if (!s || s.profile === "off") return;
    // Transcript-file structure (omitted groups, notes, full-scope text) shapes the
    // projection first; tool and assistant overlays then index into that result.
    const r=rt(s);
    r.raw=event.messages;
    const branch=ctx.sessionManager.getBranch();
    const input=s.editsPaused?event.messages:applyStructural(event.messages,branch,readStructural(branch));
    const finish=(messages:typeof event.messages)=>messages===event.messages?undefined:{messages};
    s.active=[];
    const positions=new Map<string,number[]>();
    input.forEach((m,i)=>{if(isResult(m)){s.active.push(m);const list=positions.get(m.toolCallId)??[];list.push(i);positions.set(m.toolCallId,list);}});
    s.layout={messageCount:input.length,positions};
    if(s.assistantGrant&&s.assistantGrant!==assistantIdentity(ctx))s.assistantGrant=undefined;
    s.assistantDiagnostics=undefined;
    if(assistantAllowed(s,ctx)){
      s.assistantDiagnostics={historicalSameModelMessages:0,textBlocks:0,protectedOrIneligibleTextBlocks:0,unknownProviderPayloadMessages:0,structurallyEligibleBlocks:0,unpairedOrAmbiguousBlocks:0,unmatchedOrDuplicateBlocks:0,eligibleActiveBlocks:0};
      s.assistantRows=assistantCandidates(input,branch,ctx,s.assistantDiagnostics);
    }else s.assistantRows=undefined;
    s.assistantApplied=0;s.assistantReplay=undefined;
    const assistantPositions=new Map<number,AssistantRow[]>();
    for(const row of s.assistantRows??[]){const list=assistantPositions.get(row.index)??[];list.push(row);assistantPositions.set(row.index,list);}
    const scanned=scanContextBranch(branch,positions,!s.editsPaused);
    s.ambiguousIds=scanned.ambiguous;
    s.editedIds=s.editsPaused?undefined:new Set(scanned.edits.keys());
    const stats=s.perf??={promptHits:0,promptMisses:0,promptBypasses:0,contextScans:0,contextMessages:0,branchEntries:0};
    stats.contextScans++;stats.contextMessages+=input.length;stats.branchEntries+=branch.length;
    // Native notes-backed rollover may be represented only by a changed context.
    // Invalidate an export if any selected row is no longer the same active result.
    if(s.transcript && !s.transcriptBusy) {
      const active=new Map(eligible(s).map(m=>[m.toolCallId,m]));
      const stale=[...s.transcript.rows].some(([id,row])=>{
        const m=active.get(id); return !m||m.toolName!==row.tool||digest(textOf(m))!==row.rawHash;
      });
      if(stale) {try {discardTranscript(s);} catch { /* apply still validates every row */ }}
    }
    if(s.editsPaused)return finish(input);
    const edits=timedToolEdits(s,ctx,input,branch,scanned.edits);
    if(s.layout)rememberContextSource(s.layout,input,edits);
    if (!edits.size){
      if(ctx.model?.api==="antigravity-acp"&&assistantAllowed(s,ctx))s.assistantReplay={status:"no-assistant-overlays",fullVisibleTextBytes:replayBytes(input),nativeLimitBytes:150000,note:"Approximate visible UTF-8 content, not native replay size."};
      return finish(input);
    }
    // First preserve the existing tool overlay. Apply assistant blocks as a
    // second reversible layer, without mutating the input or native history.
    const base=applyToolOverlay(input,edits,s.ambiguousIds);
    let earliest=base.length, applied=0;
    const transformed=assistantPositions.size===0?base:base.map((m,i)=>{
      const rows=assistantPositions.get(i);
      if(!rows?.some(r=>edits.has(r.id)))return m;
      const valid=new Map(assistantBlocks(m).map(r=>[r.fingerprint,r.blockIndex]));
      let changed=false;
      const content=(m as any).content.map((block:any,j:number)=>{
        const row=rows.find(r=>r.blockIndex===j&&valid.get(r.activeFingerprint??r.fingerprint)===j&&edits.has(r.id));
        if(!row)return block;
        const text=edits.get(row.id)!;
        if(!text.startsWith(`${markerFor(row.id)}\n`)||text.length>=row.text.length)return block;
        earliest=Math.min(earliest,i);applied++;changed=true;
        return {...block,text};
      });
      if(!changed)return m;
      // Preserve native metadata including non-enumerable own properties.
      const descriptors=Object.getOwnPropertyDescriptors(m);
      descriptors.content={...descriptors.content,value:content};
      return Object.create(Object.getPrototypeOf(m),descriptors);
    });
    if(ctx.model?.api==="antigravity-acp"&&assistantAllowed(s,ctx)){
      const full=replayBytes(transformed),suffix=applied?replayBytes(transformed.slice(earliest)):null;
      const limit=150000;
      // A large changed suffix is a conservative reason to bypass the entire
      // assistant overlay, rather than risk a costly rejected replay. Full
      // history may be larger but native checkpoint selection may avoid it.
      const blocked=suffix!==null&&suffix>limit;
      s.assistantReplay={status:blocked?"size-guard-bypassed":applied?"native-reconciliation":"no-assistant-overlays",fullVisibleTextBytes:full,changedSuffixTextBytes:suffix,nativeLimitBytes:limit,earliestChangedMessageIndex:applied?earliest:null,fullReplayMayExceedLimit:full>limit,note:"Approximate visible UTF-8 content, not wire size; native framing, checkpoint selection and replay may differ. Over-limit changed suffix bypasses assistant overlays, retaining saved edits. Native context rollover is an alternative if available."};
      if(blocked)return finish(base);
    }
    s.assistantApplied=applied;
    return finish(transformed);
  });
  // ctx.skills holds the host's Skill objects ({name, description, ...}); the
  // descriptive builder takes "name: description" registry rows.
  function skillRegistryRows(skills:unknown):string[]|undefined {
    if(!Array.isArray(skills))return undefined;
    const rows:string[]=[];
    for(const skill of skills){
      if(typeof skill==="string"){rows.push(skill);continue;}
      if(!skill||typeof skill!=="object")continue;
      const {name,description}=skill as {name?:unknown;description?:unknown};
      if(typeof name==="string"&&typeof description==="string")rows.push(`${name}: ${description.replace(/\s+/g," ").trim()}`);
    }
    return rows;
  }
  pi.on("before_agent_start", async (event,ctx) => {
    const sessionId=ctx?.sessionManager?.getSessionId?.();
    const previousModel=get(ctx)?.lastModel;
    // The model, agent/model rules or session preset may select another preset now.
    const rebuild=!!sessionId&&rebuildNext.delete(sessionId);
    const switched=await retarget(ctx)||rebuild;
    const stock=sessionId?isolatedSessions.get(sessionId):undefined;
    if(stock){
      // Stock: rebuild once so leaked ancestor or earlier Freehand overrides
      // cannot shape this request.
      if(!stock.rebuild&&!switched)return;
      stock.rebuild=false;
      const next=await rebuiltPrompt(ctx,event.systemPrompt);
      return next?{systemPrompt:next}:undefined;
    }
    const s=get(ctx);
    if (!s) return;
    refreshMeasurement(s,ctx);
    await refreshOmpNotes(s,ctx);
    const modelAtStart = modelKey(ctx);
    if (previousModel && modelAtStart && previousModel !== modelAtStart) resetFreehandReminderState(reminderState(s), "all", Date.now());
    resetFreehandReminderState(reminderState(s), "progress", Date.now());
    const currentModel = modelKey(ctx);
    if (previousModel && currentModel && previousModel !== currentModel) s.coldCachePending = true;
    // A native prompt preparation may retry after setActiveTools changes the base.
    // Mark the applied identity only after success; subsequent preparation is idempotent.
    if(s.assistantGrant&&s.assistantGrant!==assistantIdentity(ctx)){s.assistantGrant=undefined;s.assistantRows=undefined;s.assistantDiagnostics=undefined;s.assistantReplay=undefined;s.assistantApplied=0;}
    if(s.dynamicGrant&&s.dynamicGrant.model!==modelKey(ctx)) {
      try {await revokeDynamic(s);} catch {notifyUI(ctx,"Freehand: native tool selection did not fully restore on model change; check /freehand dynamic status.","warning");}
    }
    if(!switched && s.savedScope && s.lastModel!==modelKey(ctx)) {
      await restoreProfile(s,ctx,s.savedScope);
      notifyUI(ctx,`Freehand: model profile applied for ${s.lastModel??"unknown model"}: ${s.profile}.`,"info");
    } else if(s.lastModel && currentModel && s.lastModel!==currentModel) {
      await syncNative(s,ctx);
    }
    if (currentModel) s.lastModel = currentModel;
    if (s.profile === "off") {refreshStatus(ctx,s);await refreshPulse(ctx,s);return;}
    const effort=effortStatus(s,ctx);
    const policy = `Context hygiene is the model's job: when a [Freehand context] reminder or an alerted [FH pulse] appears, clean stale tool output in one batch at a natural break, because stale tokens are re-read and billed on every request. Never drop constraints or evidence still needed. Use help for operations. After a [FH pulse], if candidates are unclear, use freehand_context(action="inspect"). Use freehand_context(action="drop", ids=["<exact id>"]) only for strict stale IDs, freehand_context(action="shorten", id="<exact id>", summary="<faithful summary>") to keep useful evidence, and freehand_context(action="recall", id="<exact id>") before re-running a tool. A model switch leaves a cold cache; the same actions may help. Edits are reversible and may affect cache. Unknown usage is not zero. Preserve user/project constraints; delegate when useful.`;
    const fr=rt(s);
    if(s.contextAccess&&s.contextAccess!=="tool"){
      // Edits made between prompts (by the model's last turn or the user) apply now;
      // a resumed or fresh session gets its file before the first request.
      await adoptPending(s,ctx);
      try {await writeTranscript(s,ctx,fr.written??ctx.sessionManager.getBranch().filter((e:{type?:string;message?:unknown})=>e?.type==="message").map(e=>e.message));}
      catch(e) {fr.status=`transcript write failed: ${String(e)}`;}
    }
    // Remember the request boundary for cache-aware edit timing. Adoption
    // above still sees the previous request's model and timestamp.
    fr.lastRequestModel=currentModel;
    fr.lastRequestAt=Date.now();
    // A final reply with no tool call had no tool_result to carry its meter.
    // Deliver that line with the next prompt; the host places this message
    // right after the user message. Never repeat a turn already metered.
    let meterMessage:{customType:string;content:string;display:false}|undefined;
    if(!s.meter){
      fr.pendingMeter=false;
    } else if(fr.pendingMeter){
      fr.pendingMeter=false;
      const turn=typeof fr.activeTurn==="number"&&Number.isFinite(fr.activeTurn)?fr.activeTurn:Math.max(0,s.observedTurns-1);
      if(fr.lastMeterObservedTurn!==s.observedTurns&&meterDue(s,fr,turn)){
        const text=await meterLine(ctx,s,{turn:s.observedTurns,transcriptStatus:fr.status});
        fr.status=null;fr.meterCache=undefined;fr.lastMeterTurnIndex=turn;fr.lastMeterObservedTurn=s.observedTurns;fr.lastMeterRun=fr.meterRun;s.telemetryPrepared++;
        meterMessage={customType:"freehand-meter",content:text,display:false};
      }
    }
    if (!event.systemPrompt) return meterMessage?{message:meterMessage}:undefined;
    let base=Array.isArray(event.systemPrompt)?event.systemPrompt:[event.systemPrompt];
    const toolVisible=s.contextAccess!=="file";
    const effortHint=toolVisible&&effort.enabled&&effort.allowed.length ? ` Optional: freehand_context action=effort level=<${effort.allowed.join("|")}> adjusts the session reasoning level for subsequent requests; use only if useful.` : "";
    // Cues own Freehand's guidance paragraph. With the transcript file as the only surface
    // it describes the file instead of freehand_context; cues=off sends no guidance.
    const transcriptAt=fr.localUrl??fr.path??"local://freehand-transcript.json";
    const filePolicy=`Context hygiene is the model's job: when a [Freehand context] reminder or an alerted [FH pulse] appears, shorten or drop stale tool results in the transcript file in one batch at a natural break, because stale tokens are re-read and billed on every request. The conversation is mirrored in ${transcriptAt}; edits apply before the next request. Keep what you still need.`;
    const cue=s.editsPaused?"Freehand context editing is paused. The original messages are used.":toolVisible?policy:filePolicy;
    const guidance=s.cues!=="off"?[cue+effortHint]:effortHint?[effortHint.trim()]:[];
    if(s.promptMode==="descriptive"){
      // Short runtime inventory, not a workflow policy: don't name tools absent
      // from this session or tell the model to emulate native operations in Bash.
      const tools=ompSessionTools(pi.getActiveTools());
      const groups=[
        tools.coordination.length?`coordination (${tools.coordination.join(", ")})`:null,
        tools.investigation.length?`investigation checkpoints (${tools.investigation.join(", ")})`:null,
        tools.context.length?`notes-backed context (${tools.context.join(", ")})`:null,
      ].filter(Boolean);
      if(groups.length)guidance.push(`Native OMP session tools: ${groups.join("; ")}. Use these tools for live session operations rather than starting a separate shell process.`);
      const d=buildDescriptivePrompt(base,{transcriptPath:s.contextAccess==="tool"?null:(fr.localUrl??fr.path??null),contextAccess:s.contextAccess??"tool",meter:!!s.meter,projectContext:s.promptProjectContext!==false,skills:s.skillMode,skillBlocks:skillRegistryRows(ctx.skills),transcriptScope:s.transcriptScope});
      s.catalog=[];s.promptReport=undefined;fr.descriptive=d.report;
      refreshStatus(ctx,s);
      return {systemPrompt:[...d.blocks,...guidance],...(meterMessage?{message:meterMessage}:{})};
    }
    fr.descriptive=undefined;
    // Project context applies to every prompt style; Descriptive handles it in its own builder.
    if(s.promptProjectContext===false)base=stripProjectContext(base).blocks;
    const {prepared,tactics,report}=prepareCached(s,base,ctx.skills,()=>{
      const prepared=s.skillMode==="catalog" ? prepareCatalog(base,ctx.skills) : {blocks:base,rows:[],status:"full-prompt",diagnostics:undefined};
      const originalChars=base.join("\n").length;
      const tactics=prepareSelectedTactics(prepared.blocks,s.promptMode);
      const preparedChars=tactics.blocks.join("\n").length;
      return {prepared,tactics,report:{mode:s.skillMode,status:prepared.status,skills:prepared.rows.length,originalChars,preparedChars,savedChars:originalChars-preparedChars,diagnostics:prepared.diagnostics,tactics:tactics.report}};
    });
    s.catalog=prepared.rows;s.promptReport=report;
    refreshStatus(ctx,s);
    return {systemPrompt:[...tactics.blocks,...guidance],...(meterMessage?{message:meterMessage}:{})};
  });
  const commandDescription=`Freehand ${VERSION}: open settings (no args) | menu | agents [main|all|names][=preset],… | agents reset | models <pattern=preset>,… | models none | models reset | preset [auto|${RULE_PRESETS.join("|")}|<custom>] | configure | guide | explain | settings | settings advanced | configs | presets | doctor | perf | explore | statusbar on/off | telemetry ui | telemetry adaptive | telemetry meter | telemetry interval <n> | status | off | context | hybrid | tools | tools native | tools hybrid | tools bash | tools custom <names> | dynamic status | dynamic allow <names> | dynamic off | telemetry auto | telemetry manual | skills full | skills catalog | skills off | reminders native/off | ttsr native/off | intentTracing native/off | bashOutput native/raw | autoPrune native/off | meterStyle freehand/percent | editTiming immediate/cache-aware | prompt raw | prompt freehand | prompt minimal | prompt normal | prompt descriptive | prompt context on/off | prompt | cues on/off | access tool/file/both | transcript | transcript safe/full | transcript edit | transcript range [<firstGroup> <lastGroup>] | transcript rollback | meter details | completion | completion set <JSON argv> | completion off | image attach [path] | compaction | compaction native/last-resort/freehand | compaction reserve <n> | effort off | effort <ceiling> | memory | memory native | memory lean | profile save | profile save model | profile apply | profile status | profile forget | pulse | discovery | resources | resources tree | interventions | breakdown | edits status | edits pause | edits resume | assistant status | assistant on | assistant off | reset`;
  async function reloadPluginSettings(ctx:any,s:State|undefined,changes:readonly NativeSettingChange[]=[],failure?:string,preserveUnchanged=false) {
    const id=ctx.sessionManager.getSessionId();
    const next=await readNativeSettings(ctx.cwd,options.nativeSettings===true,options.readSettings,options.host);
    const outcome=(changes.length?`Saved ${changes.map(({key,value})=>(preserveUnchanged&&(key==="targetConfigs"||key==="customPresets"))?key:`${key} = ${value}`).join(", ")}. `:"")+(failure?`${failure} `:"");
    if(options.nativeSettings&&next.status!=="native")return notifyUI(ctx,`${outcome}Native plugin settings unavailable; live configuration unchanged.`,"warning");
    try {
      const previous=s?.nativeSettings??isolatedSessions.get(id)?.snapshot;
      if(preserveUnchanged){
        const projection=(prefs:NativePreferences)=>{
          const target=targetPreset(ctx,prefs);
          const resolved=resolvedPresetPreferences(prefs,target);
          return JSON.stringify([target,resolved.preset,resolved.discovery,...PRESET_OVERRIDE_KEYS.map(key=>resolved[key])]);
        };
        if(projection(previous?.preferences??{})===projection(next.preferences)){
          if(s)s.nativeSettings=next;
          else {const stock=isolatedSessions.get(id);if(stock)stock.snapshot=next;}
          const masked=changes.filter(({key,value})=>next.preferences[key]!==value).map(({key})=>key);
          return notifyUI(ctx,`${outcome}Current session unchanged.${masked.length?` Check project overrides for ${masked.join(", ")}.`:""}`,failure||masked.length?"warning":"info");
        }
      }
      if(s){s.nativeSettings=next;s.editsPaused=false;s.assistantGrant=undefined;}
      else {const stock=isolatedSessions.get(id);if(stock)stock.snapshot=next;}
      if(!preserveUnchanged)sessionPresets.delete(id);
      if(await retarget(ctx,true,true))rebuildNext.add(id);
      const active=get(ctx);
      if(s&&active)resetUI(ctx,active);
      const overrides=changes.filter(({key,value})=>next.preferences[key]!==value);
      const overridden=overrides.length?` ${overrides.map(({key})=>`Effective ${key} is still ${next.preferences[key]??"unset"}`).join("; ")}; check project overrides.`:"";
      const applied=active?`Saved/native preferences applied; requested discovery=${loadMode(next.preferences)} (registered=${registeredLoadMode}; restart if different). Session-only changes replaced.`:"Saved preferences applied: this session now runs stock OMP.";
      return notifyUI(ctx,`${outcome}${applied}${overridden}`,failure||overrides.length?"warning":"info");
    } catch(e) {return notifyUI(ctx,`${outcome}Reload failed; inspect /freehand status: ${String(e)}`,"warning");}
  }
  async function diagnoseRules(ctx:any,prefs:NativePreferences):Promise<string[]> {
    if(!prefs.agents&&!prefs.models)return [];
    try {
      const rules=parseModelRules(prefs.models??"",customPresets(prefs));
      let inventory=null;
      try {inventory=await options.host?.routingInventory?.(ctx,"error" in rules?[]:rules)??null;} catch { inventory=null; }
      return routingWarnings(prefs,inventory);
    } catch { return []; } // Incomplete inventory must not reject valid rules.
  }
  // ---- Settings workspace integration -------------------------------------
  // Active session pins: session id -> preset name, from the process-wide
  // /freehand preset map. Used for commit-time pin rejection (not just UI).
  function activePinMap():Map<string,string>{
    const pins=new Map<string,string>();
    for(const [id,name] of sessionPresets)if(name&&name!=="auto")pins.set(id,name);
    return pins;
  }
  // Preset names a live process override (agents/models raw text) still references.
  // Deleting or renaming a library entry must not leave a stale process rule that
  // resolves to a missing preset. Returns blocking preset names still in live text.
  function staleLiveRuleReferences(names:Iterable<string>,savedPrefs?:NativePreferences):string[]{
    const wanted=new Set(names);
    if(!wanted.size)return [];
    const custom:CustomPresetMap=customPresets(savedPrefs);
    const stale=new Set<string>();
    const scan=(text:string|null,kind:"agents"|"models")=>{
      if(!text)return;
      if(kind==="agents"){
        const parsed=parseAgentScope(text,custom);
        if("error" in parsed)return;
        for(const preset of Object.values(parsed.presets))if(wanted.has(preset))stale.add(preset);
      }else{
        const parsed=parseModelRules(text,custom);
        if("error" in parsed)return;
        for(const rule of parsed)if(wanted.has(rule.preset))stale.add(rule.preset);
      }
    };
    scan(liveAgentScope,"agents");
    scan(liveModelRules,"models");
    return [...stale];
  }
  const MANAGER_DOC_KEYS=["customPresets","targetConfigs"] as const;
  function ignoredManagerDocs(snapshot:SettingsSnapshot):string[]{
    return MANAGER_DOC_KEYS.filter(key=>snapshot.ignored.includes(key));
  }
  // Detect a library removal between the review base and the committed candidate
  // by parsed diff: names present before but absent after. Returns removed names.
  function detectRemovedPresets(beforeText:string|undefined,afterText:string|undefined):string[]{
    const before=parseCustomPresets(beforeText??"");
    const after=parseCustomPresets(afterText??"");
    if("error" in before||"error" in after)return [];
    const removed:string[]=[];
    for(const name of before.keys())if(!after.has(name))removed.push(name);
    return removed;
  }
  type CommitOutcome={committed:number;failure?:string;conflict?:string;removedPreset?:string;partialRename?:boolean};
  // Shared optimistic commit for every manager/workspace write. Serialized across
  // the process; fresh preflight + conflict re-read; ordered candidate-validated
  // writes; active-pin and stale-live-reference rejection at commit time. This is
  // NOT a native compare-and-swap: the conflict re-read narrows the race window but
  // a concurrent external write after the last writeNativeSetting can still win.
  async function commitManagerResult(ctx:any,s:State|undefined,base:SettingsSnapshot,result:PresetManagerResult,opts:{removedPreset?:string;initialTab?:string}={}):Promise<CommitOutcome|undefined>{
    if(result.kind==="session"){await handlePresetCommand(`preset ${result.name}`,ctx,s);return undefined;}
    if(result.kind!=="save"||!result.steps.length)return undefined;
    const touched=result.steps.map(step=>step.key);
    return withSettingsWriteLock(async()=>{
      // 1. Fresh preflight: native availability and ignored manager documents.
      const latest=await readNativeSettings(ctx.cwd,true,options.readSettings,options.host);
      if(latest.status!=="native"){
        notifyUI(ctx,"Cannot save: native plugin settings are unavailable. Re-open settings; your change was not written.","warning");
        return {committed:0,failure:"native-unavailable"};
      }
      const ignored=ignoredManagerDocs(latest);
      if(ignored.length){
        notifyUI(ctx,`Cannot save while these saved documents are invalid/ignored: ${ignored.join(", ")}. Fix them explicitly in Advanced settings or the native plugin CLI before editing; Freehand will not replace invalid text silently.`,"warning");
        return {committed:0,failure:"ignored-documents"};
      }
      // 2. Conflict guard against the review base for every touched dependency.
      const guard=settingsConflictKeys(base,latest,touched);
      if(!guard.ok){
        notifyUI(ctx,`${guard.reason} Re-open the editor to avoid overwriting external changes.`,"warning");
        return {committed:0,conflict:guard.reason};
      }
      // 3. Commit-time active pin + stale live-reference rejection. Derive the set
      //    of preset names that disappear from the library across the whole ordered
      //    write (delete removes one; rename adds the new name, rewrites references,
      //    then removes the old). The UI also blocks these, but pins and live overrides
      //    can change between review and commit, so re-check authoritatively here
      //    before any byte is written.
      const pinMap=activePinMap();
      const affectedNames=new Set<string>();
      if(opts.removedPreset)affectedNames.add(opts.removedPreset);
      if(result.removedPreset)affectedNames.add(result.removedPreset);
      if(touched.includes("customPresets")){
        const beforeText=latest.preferences.customPresets;
        const finalCustom=result.steps.filter(step=>step.key==="customPresets").map(step=>String(step.value)).at(-1);
        for(const name of detectRemovedPresets(beforeText,finalCustom))affectedNames.add(name);
      }
      for(const name of affectedNames){
        const pins=[...pinMap.values()].filter(p=>p===name).length;
        if(pins>0){
          notifyUI(ctx,`Preset ${name} is pinned by ${pins} active session${pins===1?"":"s"} (/freehand preset). Run /freehand preset auto in those sessions or re-select, then remove or rename again. No settings were written.`,"warning");
          return {committed:0,failure:"active-pin"};
        }
        // A live process override (agents/models) naming the removed/renamed-away
        // preset would dangle after the library change. Block and direct to reset.
        const stale=staleLiveRuleReferences([name],latest.preferences);
        if(stale.length){
          notifyUI(ctx,`Preset ${name} is still referenced by a live process override (${stale.join(", ")}). Run /freehand agents reset and /freehand models reset to return to saved settings, then apply this change again. No settings were written.`,"warning");
          return {committed:0,failure:"stale-live-reference"};
        }
      }
      // 4. Ordered writes with an accumulating candidate so every intermediate
      //    value is validated against the full post-step preferences. Rename is a
      //    non-atomic add-new/rewrite-refs/drop-old sequence; a mid-sequence failure
      //    is not rolled back (the add may already be durable) — report completed
      //    steps and tell the user to reopen and reconcile.
      let candidate:NativePreferences={...latest.preferences};
      let saved=0;
      let failure:string|undefined;
      let partialRename=false;
      const isRenameSequence=touched.filter(k=>k==="customPresets").length>=2;
      for(const {key,value} of result.steps){
        candidate={...candidate,[key]:value};
        try{
          await writeNativeSetting(ctx.cwd,key,value,options.writeSetting,options.host,candidate);
          saved++;
        }catch(e){
          failure=`Freehand could not save ${key}: ${String(e)}`;
          if(isRenameSequence&&saved>0)partialRename=true;
          break;
        }
      }
      if(!saved){
        notifyUI(ctx,failure??"No settings saved.","warning");
        return {committed:0,failure};
      }
      // 5. Detect an actual library removal from the parsed before/after diff so
      //    post-write pin/reference recheck uses ground truth, not just metadata.
      let committedRemoved:string|undefined;
      if(touched.includes("customPresets")){
        const beforeText=base.preferences.customPresets;
        const afterText=result.steps.filter(step=>step.key==="customPresets").map(step=>String(step.value)).at(-1);
        const removed=detectRemovedPresets(beforeText,afterText);
        if(removed.length)committedRemoved=removed[0];
      }
      const finalValues=new Map<NativeSettingChange["key"],NativeSettingChange["value"]>();
      for(const {key,value} of result.steps.slice(0,saved))finalValues.set(key,value);
      const changes=[...finalValues].map(([key,value])=>({key,value}));
      const note=partialRename
        ? `${failure}. ${saved} of ${result.steps.length} ordered steps completed; the rename may be partially applied (new preset added, references rewritten, or old name not yet removed). Reopen Settings › Presets to reconcile; do not rename again from the stale list.`
        : failure?`${failure}. No remaining settings were attempted.`:undefined;
      // 6. Reload with project-masking readback and unchanged-session semantics.
      await reloadPluginSettings(ctx,s,changes,note,true);
      return {committed:saved,failure,removedPreset:committedRemoved,partialRename};
    });
  }
  // Roles bound to one model: a session applies one role config, so name the overlap.
  function sharedRoleWarnings(prefs:NativePreferences,inventory:RoutingInventory):string[]{
    const byModel=new Map<string,string[]>();
    for(const role of configuredTargetIds(prefs,"role")){
      const model=inventory.roleModels?.[role];
      if(model)byModel.set(model,[...(byModel.get(model)??[]),role]);
    }
    return [...byModel].filter(([,roles])=>roles.length>1).map(([model,roles])=>`Roles ${roles.join(", ")} all use ${model}. A session applies one role config: the role matching its agent first (main: default; sub-agent: its name), then the rest in configured order. A model config still wins over every role.`);
  }
  // Build the authoritative workspace options for the current session/context.
  async function buildWorkspaceOptions(ctx:any,s:State|undefined,active:PresetTarget,initialTab?:WorkspaceActionOptions["initialTab"]):Promise<{options:WorkspaceActionOptions;snapshot:SettingsSnapshot}|undefined>{
    const snapshot=await readNativeSettings(ctx.cwd,true,options.readSettings,options.host);
    const prefs=snapshot.preferences;
    const id=ctx?.sessionManager?.getSessionId?.();
    const sessionPin=id?sessionPresets.get(id):undefined;
    const activeSessionPins=activePinMap();
    let inventory:RoutingInventory={};
    try{inventory=await options.host?.routingInventory?.(ctx,[])??{};}catch{inventory={};}
    const explainActive=s?{profile:s.profile,promptMode:s.promptMode,contextAccess:s.contextAccess??"tool",compactionMode:s.compactionMode??"native",telemetry:telemetryMode(s),editTiming:s.editTiming??"immediate",editsPaused:!!s.editsPaused,promptRouting:promptRouting(s)}:undefined;
    const explain=explainConfiguration({target:active,preferences:prefs,active:explainActive});
    const diagnostics=[...await diagnoseRules(ctx,{...prefs,...(liveAgentScope?{agents:liveAgentScope}:{}),...(liveModelRules?{models:liveModelRules}:{})}),...sharedRoleWarnings(prefs,inventory)];
    const opts:WorkspaceActionOptions={
      snapshot,
      inventory,
      active,
      liveAgents:liveAgentScope,
      liveModels:liveModelRules,
      sessionPin,
      activeSessionPins,
      diagnostics,
      explain,
      initialTab,
    };
    return {options:opts,snapshot};
  }
  // Shared tail for workspace preset/draft results: a session pick routes to /freehand preset,
  // an unconfirmed save asks exactly once, and every save goes through the guarded commit.
  async function finishWorkspaceResult(ctx:any,s:State|undefined,snapshot:SettingsSnapshot,result:PresetManagerResult|undefined):Promise<boolean>{
    if(!result)return true;
    if(result.kind==="session"){await handlePresetCommand(`preset ${result.name}`,ctx,s);return true;}
    if(result.kind==="save"&&!result.confirmed){
      if(!await confirmUI(ctx,result.title,`${result.review}\n\nSave to your OMP user preferences for omp-freehand? If this changes the active configuration, it is reloaded.`))return true;
    }
    await commitManagerResult(ctx,s,snapshot,result,{removedPreset:result.removedPreset});
    return true;
  }
  // Open the custom settings workspace. Returns true when the workspace handled
  // the request; false when the custom overlay is a no-op/unsupported (including RPC/headless), then the caller runs the exact legacy native dialog.
  async function openWorkspace(ctx:any,s:State|undefined,active:PresetTarget,initialTab?:WorkspaceTab):Promise<boolean> {
    if(!uiAvailable(ctx)||typeof ctx.ui.custom!=="function")return false;
    const built=await buildWorkspaceOptions(ctx,s,active,initialTab);
    if(!built)return false;
    const {options:opts,snapshot}=built;
    let action:WorkspaceAction|undefined;
    try{
      action=await openSettingsWorkspace(ctx,opts);
    }catch{
      // Custom overlay unsupported (e.g. RPC/headless/no custom UI): fall back.
      return false;
    }
    if(action===undefined)return false; // RPC / unsupported / no-op fallback
    const selected=action as WorkspaceAction|{kind:"freehand-command";command:string};
    switch(selected.kind){
      case "cancel":return true;
      case "freehand-command":await handleCommand(selected.command,ctx);return true;
      case "advanced":await savePluginSettings(ctx,s);return true;
      case "reload":await reloadPluginSettings(ctx,s);return true;
      case "reset-rules":await handleRulesCommand(selected.rule==="agents"?"agents reset":"models reset",ctx,s);return true;
      case "session-preset":await handlePresetCommand(`preset ${selected.name}`,ctx,s);return true;
      case "preset-action":return finishWorkspaceResult(ctx,s,snapshot,await workspacePresetAction(ctx,snapshot.preferences,selected.name,selected.action,opts.activeSessionPins));
      case "reset-all-targets":await commitManagerResult(ctx,s,snapshot,{kind:"save",title:"Reset all model & role configs",review:"Remove all saved model and role configs and return to OMP inherit.",steps:[{key:"targetConfigs",value:JSON.stringify({model:{},role:{}})}],confirmed:true});return true;
      case "edit-target":return finishWorkspaceResult(ctx,s,snapshot,await finishWorkspaceDraft(ctx,snapshot.preferences,selected,opts.inventory.roleModels));
    }
    return true;
  }
  async function savePluginSettings(ctx:any,s?:State) {
    const snapshot=await readNativeSettings(ctx.cwd,true,options.readSettings,options.host);
    if(snapshot.status!=="native")return notifyUI(ctx,"Cannot read installed Freehand settings in this OMP session. Run /freehand settings status for diagnostics or /freehand configure for session-only changes.","warning");
    const changes=await editNativeSettings(ctx,snapshot.preferences);
    if(!changes.length)return;
    const candidate={...snapshot.preferences};
    for(const {key,value} of changes)candidate[key]=value;
    const warnings=changes.some(({key})=>key==="agents"||key==="models")?await diagnoseRules(ctx,candidate):[];
    const review=formatNativeSettingsReview(snapshot.preferences,changes);
    const inactive=inactiveSettingNotes(candidate,changes.map(({key})=>key));
    const advisory=(warnings.length?`\n\nCheck these rules before saving:\n${warnings.join("\n")}`:"")+(inactive.length?`\n\n${inactive.join("\n")}`:"");
    if(!await confirmUI(ctx,changes.length===1?"Save Freehand plugin setting":"Save Freehand plugin settings",`Save to your OMP user preferences for omp-freehand?\n\n${review}${advisory}\n\nReloading replaces session-only Freehand changes; discovery changes require restart.`))return;
    // A routed preset has to exist before any selector referencing it is written.
    // Custom presets precede selectors in SETTINGS_SCHEMA and form order.
    const written=await withSettingsWriteLock(async()=>{
      let saved=0,failure:string|undefined;
      for(const {key,value} of changes){
        try{await writeNativeSetting(ctx.cwd,key,value,options.writeSetting,options.host,candidate);saved++;}
        catch(e){failure=`Freehand could not save ${key}: ${String(e)}`;break;}
      }
      return {saved,failure};
    });
    if(!written.saved)return notifyUI(ctx,written.failure??"No settings saved.","warning");
    return reloadPluginSettings(ctx,s,changes.slice(0,written.saved),written.failure?`${written.failure}. No remaining settings were attempted.`:undefined);
  }
  // Settings › Manage presets and /freehand presets. Steps are written in order so every
  // intermediate state stays valid (a rename adds the new name, retargets rules, then drops the old).
  async function managePresetsPage(ctx:any,s:State|undefined,page:SettingsPage,active:PresetTarget) {
    const snapshot=await readNativeSettings(ctx.cwd,true,options.readSettings,options.host);
    if(snapshot.status!=="native")return notifyUI(ctx,"Cannot read installed Freehand settings in this OMP session. Run /freehand settings status for diagnostics.","warning");
    let result;
    if(page==="configs"||page==="select-model"||page==="select-role"){
      if(snapshot.ignored.includes("targetConfigs"))return notifyUI(ctx,"The saved model/role config document is invalid. No changes made.","warning");
      let inventory:RoutingInventory={};
      try{inventory=await options.host?.routingInventory?.(ctx,[])??{};}catch{/* the picker still lists saved targets when OMP listing fails */}
      result=await manageTargetConfigs(ctx,snapshot.preferences,inventory,page==="select-model"?"model":page==="select-role"?"role":undefined,active);
    }else result=await managePresets(ctx,snapshot.preferences,activePinMap());
    if(!result)return;
    if(result.kind==="session")return handlePresetCommand(`preset ${result.name}`,ctx,s);
    if(!await confirmUI(ctx,result.title,`${result.review}\n\nSave to your OMP user preferences for omp-freehand? If this changes the active configuration, it is reloaded.`))return;
    if(result.steps.some(step=>step.key==="targetConfigs")){
      const latest=await readNativeSettings(ctx.cwd,true,options.readSettings,options.host);
      if(latest.status!=="native"||latest.ignored.includes("targetConfigs")||latest.preferences.targetConfigs!==snapshot.preferences.targetConfigs){
        return notifyUI(ctx,"Model or role configurations changed while the editor was open. Re-open the editor to avoid overwriting them.","warning");
      }
    }
    // Final write goes through the shared guarded commit (write lock, conflict guard,
    // ignored-document, active-pin and stale-reference checks), same as the workspace.
    await commitManagerResult(ctx,s,snapshot,result,{removedPreset:result.removedPreset});
  }
  // Settings this session resolves against: live state, else the stock snapshot, else a fresh read.
  async function sessionPreferences(ctx:any,s?:State):Promise<NativePreferences> {
    if(s)return s.nativeSettings?.preferences??{};
    const id=ctx?.sessionManager?.getSessionId?.();
    const snapshot=id?isolatedSessions.get(id)?.snapshot:undefined;
    if(snapshot)return snapshot.preferences;
    try {return (await readNativeSettings(ctx.cwd,options.nativeSettings===true,options.readSettings,options.host)).preferences;} catch {return {};}
  }
  // /freehand agents and /freehand models: process-wide overrides that every
  // session re-resolves at its next prompt.
  async function handleRulesCommand(rawArgs:string,ctx:any,s?:State):Promise<unknown> {
    const [word,...rest]=rawArgs.trim().split(/\s+/);
    const kind=word.toLowerCase()==="models"?"models":"agents";
    const value=rest.join(" ").trim();
    const prefs=await sessionPreferences(ctx,s);
    const live=kind==="agents"?liveAgentScope:liveModelRules;
    const label=kind==="agents"?agentScopeLabel(effectiveAgentScope(prefs)):modelRulesLabel(effectiveModelRules(prefs));
    const usage=kind==="agents"?"/freehand agents <main|all|names>[=preset],…":"/freehand models <pattern=preset>,… | none";
    if(!value)return notifyUI(ctx,`Freehand ${kind}: ${label}${live!==null?" (session command override)":""}. Use ${usage}; reset returns to saved settings.`,"info");
    if(value.toLowerCase()==="reset"){
      if(kind==="agents")liveAgentScope=null; else liveModelRules=null;
      const saved=kind==="agents"?agentScopeLabel(effectiveAgentScope(prefs)):modelRulesLabel(effectiveModelRules(prefs));
      return notifyUI(ctx,`Freehand ${kind}: ${saved} (saved settings). Each session in this OMP process switches at its next prompt.`,"info");
    }
    if(kind==="agents"){
      const parsed=parseAgentScope(value,customPresets(prefs));
      if("error" in parsed)return notifyUI(ctx,`Freehand agents unchanged: ${parsed.error}`,"warning");
      liveAgentScope=agentScopeLabel(parsed);
    } else {
      const text=value.toLowerCase()==="none"?"":value;
      const parsed=parseModelRules(text,customPresets(prefs));
      if("error" in parsed)return notifyUI(ctx,`Freehand models unchanged: ${parsed.error}`,"warning");
      liveModelRules=parsed.map(rule=>`${rule.pattern}=${rule.preset}`).join(",");
    }
    const shown=kind==="agents"?liveAgentScope:modelRulesLabel(effectiveModelRules(prefs));
    const warnings=await diagnoseRules(ctx,{...prefs,[kind]:kind==="agents"?liveAgentScope:liveModelRules});
    return notifyUI(ctx,`Freehand ${kind}: ${shown}. Each session in this OMP process switches at its next prompt. Save it in /freehand settings advanced to keep it after restart.${warnings.length?` ${warnings.join(" ")}`:""}`,warnings.length?"warning":"info");
  }
  // /freehand preset <name>: this session only; beats agent and model rules.
  // auto drops the session preset and returns to the rules.
  async function handlePresetCommand(cmd:string,ctx:any,s?:State):Promise<unknown> {
    const id=ctx?.sessionManager?.getSessionId?.();
    if(!id)return notifyUI(ctx,"Session identity unavailable; preset unchanged.","warning");
    const custom=customPresets(await sessionPreferences(ctx,s));
    const options_=["auto",...RULE_PRESETS,...custom.keys()];
    let name:string|undefined;
    if(cmd==="preset"){
    const rows=options_.map(value=>({value,label:`${value} — ${value==="auto"?"Follow the Agents and Models rules":custom.get(value)?`Custom preset based on ${custom.get(value)!.base}`:SETTING_DOCS.preset.choices[value as RulePreset].description}`}));
      const picked=await choose(ctx,`Session preset (now ${s?.preset??"stock"}${sessionPresets.has(id)?", set for this session":""})`,rows.map(row=>row.label));
      name=rows.find(row=>row.label===picked)?.value;
    } else name=cmd.slice(7).trim();
    if(!name)return;
    if(!options_.includes(name))return notifyUI(ctx,`Presets: ${options_.join(" | ")}. auto follows the agents/models rules. Session only; no new grants.`,"info");
    const definition=custom.get(name);
    const detail=name==="auto"?"Return to the preset chosen by the Agents and Models rules.":definition?`Base preset: ${definition.base}.\n${formatNativeSettingsReview({preset:definition.base},Object.entries(definition.overrides).map(([key,value])=>({key:key as NativeSettingChange["key"],value})))}`:SETTING_DOCS.preset.choices[name as RulePreset].detail;
    if(cmd==="preset"&&!await confirmUI(ctx,"Apply preset",`Apply ${name} to this session only?\n\n${detail}\n\nNo new permissions. Save it in /freehand settings advanced to keep it.`))return;
    if(name==="auto")sessionPresets.delete(id); else sessionPresets.set(id,name);
    try {
      if(await retarget(ctx,true,true))rebuildNext.add(id);
    } catch(e) {return notifyUI(ctx,`Preset failed: ${String(e)}`,"warning");}
    const now=get(ctx);
    return notifyUI(ctx,now?`Preset ${now.preset} applied for this session (${now.profile}). No effort grant created.`:"This session now runs stock OMP. /freehand preset auto returns to the rules.","info");
  }
  const canChoose = (ctx:any) => uiAvailable(ctx)&&typeof ctx.ui.select==="function";
  const canEditSettings = (ctx:any) => options.nativeSettings&&uiAvailable(ctx)&&(typeof ctx.ui.formDialog==="function"||canChoose(ctx));
  const isConfigurationCommand = (cmd:string,ctx:any) => cmd==="guide"||cmd==="explain"||cmd==="settings advanced"||cmd==="presets"||cmd==="configs"||(cmd==="settings"&&uiAvailable(ctx)&&(typeof ctx.ui.custom==="function"||canChoose(ctx)||canEditSettings(ctx)));
  // Map a settings page to the workspace's initial tab. The workspace is a single overlay;
  // when its custom UI is a no-op (RPC/headless/unsupported) the caller falls back to the
  // native dialog path.
  function workspaceTabForPage(page:SettingsPage):WorkspaceTab|undefined{
    if(page==="configs"||page==="select-model"||page==="select-role")return "targets";
    if(page==="presets")return "presets";
    if(page==="advanced"||page==="explain")return "advanced";
    return undefined;
  }
  // Native dialog dispatch for one settings page. Runs only after the workspace has
  // declined (RPC/headless/no custom UI), so it never opens the workspace a second time.
  async function configurationPage(page:string,ctx:any,target:PresetTarget,prefs:NativePreferences,s?:State) {
    if(["presets","configs","select-model","select-role"].includes(page)){
      if(canEditSettings(ctx)&&canChoose(ctx))return managePresetsPage(ctx,s,page as SettingsPage,target);
      return notifyUI(ctx,"The preset manager requires a native, interactive OMP session. Saved custom presets live in the customPresets setting.","info");
    }
    if(page==="advanced"){
      if(canEditSettings(ctx))return savePluginSettings(ctx,s);
      return notifyUI(ctx,"The saved settings editor requires a native, interactive OMP session. Use /freehand explain to see what's applied.","info");
    }
    if(page==="explain"){
      const active=s?{profile:s.profile,promptMode:s.promptMode,contextAccess:s.contextAccess??"tool",compactionMode:s.compactionMode??"native",telemetry:telemetryMode(s),editTiming:s.editTiming??"immediate",editsPaused:!!s.editsPaused,promptRouting:promptRouting(s)}:undefined;
      return notifyUI(ctx,explainConfiguration({target,preferences:prefs,active}),"info");
    }
    if(!canChoose(ctx))return notifyUI(ctx,"The preset guide requires an interactive OMP session. Use /freehand explain to see current settings or /freehand preset <name> to try a preset.","info");
    const current=`${target.preset} (${target.source}${target.rule?`: ${target.rule}`:""})${s?` · tools: ${s.profile}, prompt: ${s.promptMode}`:""}`;
    const choice=await choosePresetByGoal(ctx,current);
    if(choice)return handlePresetCommand(`preset ${choice}`,ctx,s);
  }
  async function handleConfiguration(cmd:string,ctx:any,target:PresetTarget,prefs:NativePreferences,s?:State) {
    if(cmd==="settings"){
      // Interactive TUI opens the unified workspace directly (targets tab). Only when it
      // declines (RPC / no custom UI) do we show the settings page chooser and its dialogs.
      if(await openWorkspace(ctx,s,target,"targets"))return;
      const page=canChoose(ctx)?await chooseSettingsPage(ctx):"advanced";
      if(!page)return;
      return configurationPage(page,ctx,target,prefs,s);
    }
    if(cmd==="configs"||cmd==="presets"||cmd==="settings advanced"){
      const page=cmd==="settings advanced"?"advanced":cmd;
      const initialTab=workspaceTabForPage(page as SettingsPage);
      if(canEditSettings(ctx)&&(page==="advanced"||canChoose(ctx))&&await openWorkspace(ctx,s,target,initialTab))return;
      return configurationPage(page,ctx,target,prefs,s);
    }
    return configurationPage(cmd,ctx,target,prefs,s);
  }
  // A stock session has no Freehand state; configuration still works.
  async function handleStockCommand(rawArgs:string,cmd:string,ctx:any):Promise<unknown> {
    const id=ctx?.sessionManager?.getSessionId?.();
    if(cmd==="agents"||cmd.startsWith("agents ")||cmd==="models"||cmd.startsWith("models "))return handleRulesCommand(rawArgs,ctx);
    if(cmd==="meter details")return meterDetailsCommand(undefined,ctx);
    if(cmd==="completion"||cmd.startsWith("completion "))return completionCommand(ctx,rawArgs);
    if(cmd==="image attach"||cmd.startsWith("image attach "))return imageAttachCommand(ctx,rawArgs);
    const stock=id?isolatedSessions.get(id):undefined;
    if(!stock)return notifyUI(ctx,"Freehand is not active for this agent or has not initialized.","warning");
    if(cmd!=="status"&&typeof ctx.waitForIdle==="function")await ctx.waitForIdle();
    if(!cmd&&await openWorkspace(ctx,undefined,stock.target,"targets"))return;
    if(cmd==="preset"||cmd.startsWith("preset "))return handlePresetCommand(cmd,ctx);
    if(isConfigurationCommand(cmd,ctx))return handleConfiguration(cmd,ctx,stock.target,stock.snapshot?.preferences??{});
    if(cmd==="settings reload")return reloadPluginSettings(ctx,undefined);
    const prefs=await sessionPreferences(ctx);
    const target=stock.target;
    if(cmd==="doctor"||cmd==="settings status")return notifyUI(ctx,JSON.stringify({version:VERSION,preset:"stock",presetSource:target.source,presetRule:target.rule??null,reminderSettings:resolveReminderSettings({...prefs,preset:"stock"}),agents:agentScopeLabel(effectiveAgentScope(prefs)),models:modelRulesLabel(effectiveModelRules(prefs)),routingWarnings:await diagnoseRules(ctx,prefs),nativeSettings:stock.snapshot??null},null,2),"info");
    return notifyUI(ctx,`Freehand: stock OMP for this ${ctx?.agent?.kind==="sub"?`${ctx.agent.name??"sub"} agent`:"session"} (model ${modelKey(ctx)??"unknown"}; agents=${agentScopeLabel(effectiveAgentScope(prefs))}; models=${modelRulesLabel(effectiveModelRules(prefs))}). Preset source: ${target.source}${target.rule?` (${target.rule})`:""}. Use /freehand guide to try a preset or /freehand explain to see why.`,"info");
  }
  async function handleCommand(args:string,ctx:any):Promise<unknown> {
      const rawArgs=args.trim();
      const cmd=rawArgs.toLowerCase();
      const s=get(ctx);
      if (!s) return handleStockCommand(rawArgs,cmd,ctx);
      if(cmd==="agents"||cmd.startsWith("agents ")||cmd==="models"||cmd.startsWith("models "))return handleRulesCommand(rawArgs,ctx,s);
      if(cmd==="meter details")return meterDetailsCommand(s,ctx);
      if(cmd==="completion"||cmd.startsWith("completion "))return completionCommand(ctx,rawArgs);
      if(cmd==="image attach"||cmd.startsWith("image attach "))return imageAttachCommand(ctx,rawArgs);
      const profileLocation=s.profileLocation??{path:null,source:"not-initialized"};
      const activeTarget:PresetTarget={preset:s.preset??"inherit",source:s.presetSource??"global",rule:s.presetRule};
      if(cmd==="menu")return controlCenter(ctx,(next)=>handleCommand(next,ctx),s);
      if(!cmd){
        if(uiAvailable(ctx)&&typeof ctx.ui.custom==="function"){
          await ctx.waitForIdle?.();
          if(await openWorkspace(ctx,s,activeTarget,"targets"))return;
        }
        return controlCenter(ctx,(next)=>handleCommand(next,ctx),s);
      }
      if (cmd === "status") return notifyUI(ctx,`Freehand ${VERSION}: ${s.profile}; preset=${s.preset??"inherit"}; agents=${agentScopeLabel(effectiveAgentScope(s.nativeSettings?.preferences))}; models=${modelRulesLabel(effectiveModelRules(s.nativeSettings?.preferences))}; presetSource=${s.presetSource??"global"}${s.presetRule?` (${s.presetRule})`:""}; prompt=${s.promptMode}; promptRouting=${promptRouting(s)}; skills=${s.skillMode}; reminders=${s.reminders??"native"}; ttsr=${s.ttsr??"native"}; tracing=${s.intentTracing??"native"}; bashOutput=${s.bashOutput??"native"}; autoPrune=${s.autoPrune??"native"}; meterStyle=${s.meterStyle??"percent"}; editTiming=${s.editTiming??"immediate"}; compaction=${s.compactionMode??"native"}; memory=${s.memoryMode}; telemetry=${telemetryMode(s)}; effort=${effortStatus(s,ctx).ceiling??"off"}; observedTurns=${s.observedTurns}; preparedBatches=${s.telemetryPrepared}; edits=${readEdits(ctx.sessionManager.getBranch()).size}; overlay=${s.editsPaused?"paused":"active"}; assistant=${assistantAllowed(s,ctx)?"on":"off"}; transcript=${s.transcript?"open":"none"}; file=${rt(s).pathKind??(s.contextAccess==="tool"?"off":"pending")}; tools=${pi.getActiveTools().join(", ")}`,"info");
      if (typeof ctx?.waitForIdle === "function") await ctx.waitForIdle();
      if(cmd==="doctor")return notifyUI(ctx,JSON.stringify({version:VERSION,preset:s.preset??"inherit",presetSource:s.presetSource??"global",presetRule:s.presetRule??null,reminderSettings:reminderSettingsFor(s),routingWarnings:await diagnoseRules(ctx,{...s.nativeSettings?.preferences,agents:agentScopeText(s.nativeSettings?.preferences),models:liveModelRules??s.nativeSettings?.preferences.models??""}),agents:agentScopeLabel(effectiveAgentScope(s.nativeSettings?.preferences)),models:modelRulesLabel(effectiveModelRules(s.nativeSettings?.preferences)),compatibility:compatibility(pi,ctx),nativeSettings:s.nativeSettings??null,nativeOverrides:s.nativeStatus??null,freehandMode:{ttsr:s.ttsr??"native",intentTracing:s.intentTracing??"native",bashOutput:s.bashOutput??"native",autoPrune:s.autoPrune??"native",meterStyle:s.meterStyle??"percent",editTiming:s.editTiming??"immediate",compaction:{mode:s.compactionMode??"native",reserve:s.compactionReserve??95,last:s.nativeStatus?.compaction??null}},promptRouting:promptRouting(s),promptTemplate:s.promptTemplate??null,promptTemplateReason:s.promptTemplateReason??null,profileLocation,requestedLoadMode:registeredLoadMode,presentation:"not-wire-verified",notes:["Plugin settings snapshot; restart or explicit reload after edits.","Session-only native overrides are listed in nativeOverrides and restored on plugin off/shutdown.","FreeHand compaction uses a fixed contextWindow-16384 token threshold and pins providers.cacheWarmingStrategy=keepalive; last-resort keeps the percent reserve; both disable idle compaction.","autoPrune=off disables OMP's cache-aware stale-read and useless-result pruning; presets keep it native.","Descriptive mode writes freehand-system-prompt.md in the transcript root and registers one exact provider/model pattern; a missing host registry falls back to per-turn filtering.","Legacy exact-model grants stay scoped; no permissions are changed.","Native Shake public editing API is not integrated.","Provider and child usage can be absent."]},null,2),"info");
      if(cmd==="perf") {
        const totalCalls=Object.values(s.perf?.actions??{}).reduce((a,b)=>a+b,0);
        return notifyUI(ctx,JSON.stringify({counters:s.perf??{},usageSummary:{totalCalls,missedOpportunities:s.perf?.missedOpportunities??0,cleanupOpportunityOpen:!!s.cleanupOpportunityOpen,reclaimableChars:reclaimableSummary(s).reclaimableChars,telemetryMode:telemetryMode(s)},cacheEnabled:s.uiPrefs?.promptCache!==false,cached:!!s.promptCache,scope:"Local projection work only; not model token/time savings. No polling or cached mutable journal."},null,2),"info");
      }
      if(isConfigurationCommand(cmd,ctx))return handleConfiguration(cmd,ctx,activeTarget,s.nativeSettings?.preferences??{},s);
      if(cmd==="settings"||cmd==="settings status"){
        return notifyUI(ctx,JSON.stringify({settings:s.nativeSettings??null,live:{preset:s.preset??"inherit",presetSource:s.presetSource??"global",presetRule:s.presetRule??null,agents:agentScopeLabel(effectiveAgentScope(s.nativeSettings?.preferences)),models:modelRulesLabel(effectiveModelRules(s.nativeSettings?.preferences)),prompt:s.promptMode,tools:s.profile,telemetry:telemetryMode(s),interval:s.uiPrefs?.telemetryInterval??8,pressureThreshold:s.uiPrefs?.pressureThreshold??60,editsPaused:!!s.editsPaused},path:profileLocation.path,note:"In the terminal, /freehand opens the settings workspace; /freehand menu opens the quick actions; /freehand explain shows the active settings; /freehand configure changes only this session. Use /freehand settings reload after changes made outside Freehand. Discovery changes require restart. Native settings cannot grant effort control."},null,2),"info");
      }
      if(cmd==="settings reload")return reloadPluginSettings(ctx,s);
      if(cmd==="preset"||cmd.startsWith("preset "))return handlePresetCommand(cmd,ctx,s);
      if(cmd==="configure"){
        const category=await choose(ctx,"Freehand session configuration",["Prompt style","Project context in descriptive prompt","Tool profile","Context access","Transcript scope","Skill exposure","Memory exposure","Telemetry","Meter style","Edit timing","Cues","Reminders","TTSR","Intent tracing","Bash output","Auto-prune","Compaction","Effort grant","Context editing","Status indicator"]);
        const choices:Record<string,{prefix:string;values:string[];doc?:DocumentedSetting;docValue?:Record<string,string>}>={"Prompt style":{prefix:"prompt",values:["normal","minimal","freehand","raw","descriptive"],doc:"promptMode"},"Project context in descriptive prompt":{prefix:"prompt context",values:["on","off"],doc:"promptProjectContext",docValue:{on:"true",off:"false"}},"Tool profile":{prefix:"tools",values:["native","hybrid","bash"],doc:"toolProfile"},"Context access":{prefix:"access",values:["tool","file","both"],doc:"contextAccess"},"Transcript scope":{prefix:"transcript",values:["safe","full"],doc:"transcriptScope"},"Skill exposure":{prefix:"skills",values:["catalog","full","off"],doc:"skillMode"},"Memory exposure":{prefix:"memory",values:["native","lean"],doc:"memoryMode"},"Telemetry":{prefix:"telemetry",values:["manual","auto","adaptive","ui","meter"],doc:"telemetry"},"Meter style":{prefix:"meterStyle",values:["freehand","percent"],doc:"meterStyle"},"Edit timing":{prefix:"editTiming",values:["immediate","cache-aware"],doc:"editTiming"},"Cues":{prefix:"cues",values:["on","off"],doc:"cues"},"Reminders":{prefix:"reminders",values:["native","off"],doc:"reminders"},"TTSR":{prefix:"ttsr",values:["native","off"],doc:"ttsr"},"Intent tracing":{prefix:"intentTracing",values:["native","off"],doc:"intentTracing"},"Bash output":{prefix:"bashOutput",values:["native","raw"],doc:"bashOutput"},"Auto-prune":{prefix:"autoPrune",values:["native","off"],doc:"autoPrune"},"Compaction":{prefix:"compaction",values:["native","last-resort","freehand"],doc:"compaction"},"Effort grant":{prefix:"effort",values:["off",...effortChoices(ctx)]},"Context editing":{prefix:"edits",values:["pause","resume"],doc:"contextEditing",docValue:{pause:"paused",resume:"enabled"}},"Status indicator":{prefix:"statusbar",values:["on","off"],doc:"statusIndicator",docValue:{on:"true",off:"false"}}};
        const row=choices[category];
        // "value — what it does", from the same text as /freehand settings.
        const docChoices:Record<string,{description:string}>|undefined=row.doc?(SETTING_DOCS[row.doc] as SettingDoc).choices:undefined;
        const labels=row.values.map(value=>{const choice=docChoices?.[row.docValue?.[value]??value];return {value,label:choice?`${value} — ${choice.description}`:value};});
        const picked=await choose(ctx,row.doc?`${category} — ${SETTING_DOCS[row.doc].help}`:category,labels.map(item=>item.label));
        const value=labels.find(item=>item.label===picked)?.value;if(!value)return;
        if(category==="Effort grant"&&value!=="off"&&!await confirmUI(ctx,"Grant reasoning control",`Allow this exact model (${modelKey(ctx)??"unknown"}) to change session effort up to ${value}? This is not a spending limit.`))return;
        if(category==="Tool profile"&&!await confirmUI(ctx,"Change tool profile",`Apply ${value} to the current native selection? OMP permissions still apply.`))return;
        return handleCommand(`${row.prefix} ${value}`,ctx);
      }
      if(cmd==="statusbar on"||cmd==="statusbar off"){s.uiPrefs={...s.uiPrefs??effectiveUi({}),statusIndicator:cmd.endsWith("on")};return notifyUI(ctx,`Freehand status indicator ${cmd.endsWith("on")?"on":"off"} (session only).`,"info");}
      if(cmd.startsWith("telemetry interval ")){const n=Number(cmd.slice("telemetry interval ".length));if(!Number.isInteger(n)||n<1||n>128)return notifyUI(ctx,"Choose an integer 1–128.","warning");s.uiPrefs={...s.uiPrefs??effectiveUi({}),telemetryInterval:n};s.lastFooter=undefined;s.lastUiPulse=undefined;return notifyUI(ctx,`Telemetry interval ${n} observed turns (session only).`,"info");}
      if(cmd==="explore"){
        if(!uiAvailable(ctx)||typeof ctx.ui.select!=="function")return notifyUI(ctx,"Interactive UI unavailable. Use freehand_context history/groups/recall or native history://.","info");
        const mode=await choose(ctx,"Context explorer",["Group by turn","Group by batch","Search recorded text","Restore saved overlay"]);if(!mode)return;
        let branch=ctx.sessionManager.getBranch();const edits=readEdits(branch);
        if(mode==="Search recorded text"){
          if(typeof ctx.ui.input!=="function")return notifyUI(ctx,"Native text input unavailable.","warning");
          const q=await ctx.ui.input("Literal search query (current branch)");if(!q)return;
          let offset=0;for(let pages=0;pages<100;pages++){const result=historySearch(ctx.sessionManager.getBranch(),q,offset);const rows=(result as any).results??[];if(!rows.length)return notifyUI(ctx,`No further matches. ${(result as any).coverage??(result as any).status}.`,"info");const labels=rows.map((x:any,i:number)=>`${i+1}. ${safeText(x.role,30)} · ${safeText(x.excerpt,100).replace(/\n/g," ")}`);if((result as any).nextOffset!==null)labels.push("Next page");const picked=await choose(ctx,`History search (${(result as any).coverage})`,labels);if(!picked)return;if(picked==="Next page"){offset=(result as any).nextOffset;continue;}return notifyUI(ctx,safeText(rows[labels.indexOf(picked)].excerpt,400),"info");}return;
        }
        if(mode==="Restore saved overlay"){
          const ids=[...edits.keys()].filter(x=>!ASSISTANT_ID.test(x));if(!ids.length)return notifyUI(ctx,"No saved tool-result overlays.","info");let off=0,selected:string|undefined;for(let p=0;p<100;p++){const page=ids.slice(off,off+25),labels=page.map((id,i)=>`${i+1}. ${safeText(id,160)}`);if(off+25<ids.length)labels.push("Next page");const picked=await choose(ctx,"Restore exact saved result ID",labels);if(!picked)return;if(picked==="Next page"){off+=25;continue;}selected=page[labels.indexOf(picked)];break;}if(!selected||!await confirmUI(ctx,"Restore overlay",`Restore original active result for ${safeText(selected,160)}? Does not reinsert compacted history.`))return;
          if(s.transcriptBusy||!readEdits(ctx.sessionManager.getBranch()).has(selected))return notifyUI(ctx,"Overlay no longer available or edit operation busy.","warning");
          s.transcriptBusy=true;try{discardTranscript(s);await pi.appendEntry(BATCH_ENTRY,{edits:[{id:selected,replacement:null}]});s.editedIds?.delete(selected);return notifyUI(ctx,"Saved overlay cleared; original journal unchanged.","info");}finally{s.transcriptBusy=false;}
        }
        const groupMode=mode==="Group by turn"?"turn":"batch";let offset=0;
        for(let pages=0;pages<100;pages++){
          branch=ctx.sessionManager.getBranch();const listing:any=contextGroups(s,branch,readEdits(branch),groupMode,undefined,offset);const rows=listing.groups??[];
          if(!rows.length)return notifyUI(ctx,`No active groups (${listing.status}); run a normal request first or resume edits.`,"info");
          const labels=rows.map((g:any,i:number)=>`${i+1}. ${safeText(g.id,100)} · ${g.eligibleResults} results · ${g.visibleChars} chars`);if(listing.nextOffset!==null)labels.push("Next page");
          const picked=await choose(ctx,`Context groups · ${groupMode}`,labels);if(!picked)return;if(picked==="Next page"){offset=listing.nextOffset;continue;}
          const gid=rows[labels.indexOf(picked)].id;let rowOffset=0;
          for(let inner=0;inner<100;inner++){
            const currentBranch=ctx.sessionManager.getBranch(),detail:any=contextGroups(s,currentBranch,readEdits(currentBranch),groupMode,gid,rowOffset),rs=detail.results??[];if(!rs.length)return notifyUI(ctx,"Group unavailable or no further rows.","info");
            const names=rs.map((x:any,i:number)=>`${i+1}. ${safeText(x.tool,40)} · ${x.visibleChars}/${x.chars} chars · ${safeText(x.id,100)}`);if(detail.nextOffset!==null)names.push("Next page");const row=await choose(ctx,`Group ${safeText(gid,100)}`,names);if(!row)return;if(row==="Next page"){rowOffset=detail.nextOffset;continue;}
            const target=rs[names.indexOf(row)],originals=ctx.sessionManager.getBranch().filter((e:any)=>e.type==="message"&&isResult(e.message)&&e.message.toolCallId===target.id);if(originals.length!==1)return notifyUI(ctx,"Original no longer uniquely identifiable.","warning");
            return notifyUI(ctx,`Recorded original (preview; ${target.chars} chars):\n${safeText(textOf(originals[0].message),1800)}`,"info");
          }return;
        }return;
      }

      if(cmd==="edits"||cmd==="edits status") return notifyUI(ctx,JSON.stringify({mode:s.editsPaused?"paused":"active",saved:readEdits(ctx.sessionManager.getBranch()).size,note:"Pause bypasses only Freehand context edits in this loaded session. No journal deletion, retry, or compaction. Restart resumes the overlay."},null,2),"info");
      if(cmd==="edits pause"||cmd==="edits resume") {
        if(s.transcriptBusy)return notifyUI(ctx,"A context edit operation is in progress; try again when idle.","warning");
        try {discardTranscript(s);} catch {return notifyUI(ctx,"Temporary transcript cleanup failed; discard it before switching overlay mode.","warning");}
        s.editsPaused=cmd.endsWith("pause");
        if(s.editsPaused)resetFreehandReminderState(reminderState(s),"context",Date.now());
        if(s.editsPaused){s.editedIds=undefined;s.cleanupOpportunityOpen=false;}
        return notifyUI(ctx,`Freehand context overlay ${s.editsPaused?"paused; original active messages will be used on subsequent requests":"resumed; saved edits apply on subsequent requests"}. No provider retry or history change triggered.`,"info");
      }
      if(cmd==="assistant"||cmd==="assistant status")return notifyUI(ctx,JSON.stringify({enabled:assistantAllowed(s,ctx),model:modelKey(ctx),api:ctx.model?.api??null,replay:s.assistantReplay??null,recovery:s.assistantRecovery??null,saved:[...readEdits(ctx.sessionManager.getBranch()).keys()].filter(id=>ASSISTANT_ID.test(id)).length,note:"Experimental, session/model scoped; not saved to profile. On re-enables saved eligible assistant overlays. Off bypasses them without deleting them. Normal reset/restore clears them."},null,2),"info");
      if(cmd==="assistant on"||cmd==="assistant off"){
        if(s.transcriptBusy)return notifyUI(ctx,"A context operation is in progress.","warning");
        if(cmd.endsWith("off")){s.assistantGrant=undefined;s.assistantRows=undefined;s.assistantDiagnostics=undefined;s.assistantApplied=0;s.assistantReplay=undefined;return notifyUI(ctx,"Assistant overlays disabled; saved entries retained, originals used for subsequent requests.","info");}
        if(s.profile==="off"||!assistantIdentity(ctx))return notifyUI(ctx,"Assistant editing requires active Freehand and a known model/API identity. No change made.","warning");
        s.assistantGrant=assistantIdentity(ctx)!;s.assistantRows=undefined;s.assistantDiagnostics=undefined;s.assistantRecovery=undefined;s.assistantReplay=undefined;s.assistantApplied=0;
        return notifyUI(ctx,"Experimental assistant editing enabled for this loaded model/session; existing eligible saved overlays may reapply. Use assistant_inspect after the next request. Not saved to profile.","info");
      }
      if(cmd==="interventions"||cmd==="interventions status") {
        let settings:Record<string,unknown>|null=null;
        let registryStatus="unavailable";
        try {
          // OMP's registry lookup, passed in by the plugin entry; read this
          // session's own settings scope (including session-only overrides).
          const lookup=options.host?.lookup;
          const scope=options.host?.findScopedSettings?.(ctx.cwd);
          if(scope&&typeof lookup==="function") {settings=readInterventionSettings(scope,lookup);registryStatus="read-only";}
        } catch { /* no fallback reads or settings writes */ }
        const counts=s.interventionCounts??{};
        return notifyUI(ctx,JSON.stringify({model:modelKey(ctx),profile:s.profile,registryStatus,settings,
          observedEvents:{ttsrTriggered:counts.ttsr_triggered??0,todoReminder:counts.todo_reminder??0,autoCompactionStart:counts.auto_compaction_start??0,autoRetryStart:counts.auto_retry_start??0},
          scope:"Observed main-session event emissions while Freehand is active, since load or last session/branch transition; across model changes. Not historical counts, actual warning counts, or a cost ledger.",
          nativeControls:{advisor:"/advisor status; /advisor on; /advisor off",subagentAdvisor:"/agents (per-agent advisor)",other:"/settings"},
          note:"Read-only effective settings, not proof of runtime activity. Advisor roster and per-rule overrides may differ; mid-run nudges and hidden capture calls are not fully covered by events. Ratchet is a callable feature, not automatic intervention. Parent overrides may be inherited by children; Freehand writes only the session-only overrides listed in /freehand doctor nativeOverrides and does not suppress events."},null,2),"info");
      }
      if(cmd==="compaction"||cmd==="compaction status") return notifyUI(ctx,JSON.stringify({freehand:{mode:s.compactionMode??"native",reserve:s.compactionReserve??95,last:s.nativeStatus?.compaction??null,note:"last-resort applies session-only compaction.thresholdPercent=reserve; freehand applies a fixed compaction.thresholdTokens=contextWindow-16384. Both disable idle compaction and pin providers.cacheWarmingStrategy=keepalive. Manual /compact and overflow recovery stay native; compaction.enabled is untouched."},nativeOverrides:s.nativeStatus??null,nativeContext:nativeContextStatus(s,ctx)},null,2),"info");
      if(cmd==="compaction native"||cmd==="compaction last-resort"||cmd==="compaction freehand"){
        s.compactionMode=cmd.endsWith("native")?"native":cmd.endsWith("freehand")?"freehand":"last-resort";
        await syncNative(s,ctx);
        const last=s.nativeStatus?.compaction;
        const detail=s.compactionMode==="last-resort"?` (native threshold ${s.compactionReserve??95}%, idle compaction off)`:s.compactionMode==="freehand"?last?.fallback?` (context window unknown; last-resort reserve ${s.compactionReserve??95}% used)`:` (fixed threshold ${last?.thresholdTokens??"unknown"} tokens, idle compaction off)`:"";
        return notifyUI(ctx,`Freehand compaction: ${s.compactionMode}${detail}. Session only.`,"info");
      }
      if(cmd.startsWith("compaction reserve ")){const n=Number(cmd.slice("compaction reserve ".length));if(!Number.isInteger(n)||n<50||n>99)return notifyUI(ctx,"Choose an integer 50–99.","warning");s.compactionReserve=n;await syncNative(s,ctx);return notifyUI(ctx,`Freehand compaction reserve: ${n}%. Session only.`,"info");}
      if(cmd==="discovery"||cmd==="discovery status")return notifyUI(ctx,JSON.stringify({requestedLoadMode:registeredLoadMode,selected:pi.getActiveTools().includes(TOOL),nativeMode:"not-inspected",note:"Startup setting or OMP_FREEHAND_DISCOVERABLE=1/0. Native OMP determines presentation and approval; selection does not prove direct schema exposure. Restart required."},null,2),"info");
      if(cmd==="pulse")return notifyUI(ctx,await footer(ctx,s),"info");
      if(cmd==="resources") return notifyUI(ctx,JSON.stringify(resourceLedger(ctx),null,2),"info");
      if(cmd==="resources tree") return notifyUI(ctx,JSON.stringify(treeResources(ctx),null,2),"info");
      if(cmd==="profile" || cmd==="profile status") {
        try {return notifyUI(ctx,JSON.stringify({path:profileLocation.path,saved:readProfile(profileLocation.path),nativeSettings:s.nativeSettings,note:"Legacy exact-model profiles apply at startup and at the next normal user prompt after a model change; unmatched models are off unless an explicit model rule or session preset selects Freehand. Up to 16 exact bindings. Global save replaces all bindings. Live changes are not saved automatically. Mid-loop retries are not profile boundaries."},null,2),"info");}
        catch(e) {return notifyUI(ctx,`Profile unavailable: ${String(e)}`,"warning");}
      }
      if(cmd==="profile save" || cmd==="profile save model") {
        try {
          const onlyModel=cmd==="profile save model"?modelKey(ctx):null;
          if(cmd==="profile save model"&&!onlyModel) return notifyUI(ctx,"Current model identity unavailable; profile not saved.","warning");
          effortStatus(s,ctx); // Clear a stale model-specific grant before saving.
          const snapshot=sessionSnapshot(s,onlyModel);
          if(onlyModel) {
            const previous=readProfile(profileLocation.path);
            const others=previous?.onlyModel?scopedRows(previous).filter(row=>row.onlyModel!==onlyModel):[];
            if(others.length>=16) throw new Error("Maximum 16 model bindings; use profile save to replace with a global profile or profile forget to clear.");
            if(others.length) snapshot.modelProfiles=others;
          }
          saveProfile(snapshot,profileLocation.path);
          s.savedScope=onlyModel?snapshot:undefined;
          s.lastModel=modelKey(ctx);
          return notifyUI(ctx,`Freehand preferences saved: ${profileLocation.path}. Native settings may override non-authorization fields on restart. UI-only mode/interval are native settings, not legacy profile fields. ${onlyModel?`Exact model binding: ${onlyModel}; unmatched models off unless a model rule or session preset opts them in.`:"Global profile; previous model bindings replaced."} Any effort permission is exact-model only.`,"info");
        } catch(e) {return notifyUI(ctx,`Profile save failed: ${String(e)}`,"warning");}
      }
      if(cmd==="profile apply") {
        try {
          const saved=readProfile(profileLocation.path);
          if(!saved)return notifyUI(ctx,"No saved Freehand profile.","warning");
          await restoreProfile(s,ctx,saved);
          s.savedScope=saved.onlyModel?saved:undefined;
          return notifyUI(ctx,`Freehand saved profile applied: ${s.profile}; prompt=${s.promptMode}.`,"info");
        } catch(e) {return notifyUI(ctx,`Profile apply failed: ${String(e)}`,"warning");}
      }
      if(cmd==="profile forget") {
        try {if(!profileLocation.path)throw new Error("Scoped profile path unavailable");unlinkSync(profileLocation.path);} catch(e:any) {if(e?.code!=="ENOENT")return notifyUI(ctx,`Profile removal failed: ${String(e)}`,"warning");}
        s.savedScope=undefined;
        return notifyUI(ctx,"Saved Freehand profile cleared. Current session unchanged; future starts use native settings or context-only defaults.","info");
      }
      if(cmd==="dynamic"||cmd==="dynamic status")return notifyUI(ctx,JSON.stringify(dynamicStatus(s,ctx),null,2),"info");
      if(cmd==="dynamic off") {
        try {await revokeDynamic(s);return notifyUI(ctx,"Dynamic tool grant revoked; session additions removed from native selection.","info");}
        catch(e){return notifyUI(ctx,`Dynamic revoke incomplete: ${String(e)}`,"warning");}
      }
      if(cmd.startsWith("dynamic allow ")) {
        try {
          const key=modelKey(ctx);
          if(!key||!isRestricted(s.profile))throw new Error("Use hybrid, bash or custom first");
          const names=validateCustomTools(rawArgs.slice("dynamic allow ".length).split(",").map(t=>t.trim()));
          const registered=registeredNames(), current=pi.getActiveTools();
          if(!current.includes(TOOL))throw new Error("Freehand not active in native selection");
          const missing=names.filter(t=>!s.original.includes(t)||!registered.has(t));
          if(missing.length)throw new Error(`Not in original native selection and live registry: ${missing.join(", ")}`);
          // Replacing a grant is explicit and removes only our earlier additions.
          await revokeDynamic(s);
          s.dynamicGrant={model:key,names,added:new Set()};
          return notifyUI(ctx,JSON.stringify(dynamicStatus(s,ctx),null,2),"info");
        } catch(e){return notifyUI(ctx,`Dynamic grant unchanged or revoke incomplete: ${String(e)}`,"warning");}
      }
      if(cmd==="tools") return notifyUI(ctx,JSON.stringify(toolStatus(s),null,2),"info");
      if(cmd==="tools custom" || cmd.startsWith("tools custom ")) {
        try {
          const selected=cmd==="tools custom"?undefined:validateCustomTools(rawArgs.slice("tools custom ".length).split(",").map(t=>t.trim()));
          await apply(s,"custom",selected);
          return notifyUI(ctx,JSON.stringify(toolStatus(s),null,2),"info");
        } catch(e) {return notifyUI(ctx,`Cannot change custom toolset: ${String(e)}`,"warning");}
      }
      const selection:Profile|undefined=cmd==="tools native"?"context":cmd==="tools hybrid"?"hybrid":cmd==="tools bash"?"bash":cmd==="off"||cmd==="context"||cmd==="hybrid"||cmd==="bash"?cmd:undefined;
      if(selection) {
        if(selection==="off") { try{discardTranscript(s);}catch(e){return notifyUI(ctx,`Cannot clean transcript: ${String(e)}`,"warning");} }
        const previousProfile=s.profile;
        await syncNative(s,ctx,selection);
        try{await apply(s,selection);}catch(e){await syncNative(s,ctx,previousProfile);return notifyUI(ctx,`Cannot change Freehand toolset: ${String(e)}`,"warning");}
        if(selection==="off") s.effortGrant=undefined;
        return notifyUI(ctx,`Freehand: ${selection}. Applies to following requests. /freehand tools for active tool names.`,"info");
      }
      if (cmd === "memory") return notifyUI(ctx,JSON.stringify(memoryStatus(s),null,2),"info");
      if (cmd === "memory native" || cmd === "memory lean") {
        const previous=s.memoryMode;
        s.memoryMode=cmd.endsWith("native")?"native":"lean";
        try { if(s.profile!=="off") await apply(s,s.profile); }
        catch(e) { s.memoryMode=previous; return notifyUI(ctx,`Cannot change memory tool selection: ${String(e)}`,"warning"); }
        return notifyUI(ctx,JSON.stringify(memoryStatus(s),null,2),"info");
      }
      if (cmd === "effort" || cmd.startsWith("effort ")) {
        if(cmd==="effort") return notifyUI(ctx,JSON.stringify(effortStatus(s,ctx),null,2),"info");
        const value=cmd.slice(7).trim();
        if(value==="off") {
          s.effortGrant=undefined;
          return notifyUI(ctx,"Freehand effort control off. Current session level unchanged; use OMP's native effort selector to change it.","info");
        }
        if(s.profile==="off" || !isEffort(value)) return notifyUI(ctx,"Enable Freehand first; choose a concrete ceiling: minimal, low, medium, high, xhigh, max.","warning");
        const key=modelKey(ctx), supported=effortChoices(ctx), current=pi.getThinkingLevel();
        if(!key || !isEffort(current) || !supported.some(e=>EFFORTS.indexOf(e)<=EFFORTS.indexOf(value))) return notifyUI(ctx,"No eligible concrete model effort metadata for that ceiling. Leave OMP in control.","warning");
        s.effortGrant={modelKey:key,ceiling:value};
        return notifyUI(ctx,`Freehand effort enabled for ${key}; ceiling=${value}; current unchanged (${current}). This grants session-level changes, not a spending limit. /freehand effort off revokes access.`,"info");
      }
      if (cmd === "telemetry meter") {
        s.meter=true;s.autoTelemetry=false;
        s.uiPrefs={...s.uiPrefs??effectiveUi({}),uiTelemetry:false,adaptiveTelemetry:false,...(typeof s.nativeSettings?.preferences?.telemetryInterval!=="number"?{telemetryInterval:1}:{})};
        rt(s).meterCache=undefined;rt(s).lastMeterTurnIndex=undefined;s.lastFooter=undefined;s.lastAlertKey=undefined;resetUI(ctx,s);
        await syncNative(s,ctx);
        return notifyUI(ctx,`Freehand telemetry: meter (one neutral line every ${s.uiPrefs.telemetryInterval} turn(s), delivered as passive context after the turn's tool results; no advice).`,"info");
      }
      if (cmd === "telemetry auto" || cmd === "telemetry manual" || cmd==="telemetry ui" || cmd === "telemetry adaptive") {
        const adaptive=cmd==="telemetry adaptive";
        s.meter=false;rt(s).meterCache=undefined;rt(s).lastMeterTurnIndex=undefined;
        s.autoTelemetry=cmd==="telemetry auto";
        s.uiPrefs={...s.uiPrefs??effectiveUi({}),uiTelemetry:cmd==="telemetry ui",adaptiveTelemetry:adaptive};
        s.lastFooter=undefined;
        s.lastAlertKey=undefined;
        resetUI(ctx,s);
        await syncNative(s,ctx);
        return notifyUI(ctx,`Freehand telemetry: ${adaptive?"adaptive (model-visible only on flagged pressure or cold cache)":s.uiPrefs.uiTelemetry?"UI-only (no model tokens)":s.autoTelemetry?"auto (passive tool-result context)":"manual (meter)"}.`,"info");
      }
      if (cmd === "cues on" || cmd === "cues off") {
        s.cues=cmd==="cues on"?"on":"off";s.lastFooter=undefined;s.lastAlertKey=undefined;
        return notifyUI(ctx,`Freehand cues: ${s.cues}. ${s.cues==="off"?"No policy line and no advice in pulses; prompt and meter stay descriptive.":"Policy line and pulse advice enabled."} Applies to following requests.`,"info");
      }
      if (cmd === "access tool" || cmd === "access file" || cmd === "access both") {
        const previous=s.contextAccess;
        s.contextAccess=cmd.slice(7) as "tool"|"file"|"both";
        await syncNative(s,ctx);
        try {await apply(s,s.profile);}
        catch(e) {s.contextAccess=previous;await syncNative(s,ctx);return notifyUI(ctx,`Context access unchanged: ${String(e)}`,"warning");}
        return notifyUI(ctx,`Freehand context access: ${s.contextAccess}. ${s.contextAccess==="tool"?"freehand_context tool only.":`Transcript file ${rt(s).path??"is written after the next turn"}${s.contextAccess==="file"?"; freehand_context hidden":"; freehand_context also available"}.`} Prompt changes apply at the next user prompt.`,"info");
      }
      if (cmd === "transcript edit") return transcriptEditCommand(s,ctx);
      if (cmd === "transcript range" || cmd.startsWith("transcript range ")) return transcriptRangeCommand(s,ctx,rawArgs.slice("transcript range".length).trim());
      if (cmd === "transcript rollback") return transcriptRollbackCommand(s,ctx);

      if (cmd === "transcript" || cmd === "transcript status") {
        const fr=rt(s);
        return notifyUI(ctx,JSON.stringify({access:s.contextAccess??"tool",scope:s.transcriptScope??"safe",path:fr.path??null,location:fr.pathKind??null,address:fr.localUrl??fr.path??null,written:!!fr.lastDoc,entries:fr.lastDoc?.entries.length??0,lastStatus:fr.status??null,paused:!!s.editsPaused,note:"Accepted edits are journaled and reversible (/freehand reset clears tool-result edits). Invalid edits are rejected whole and reported in the meter line."},null,2),"info");
      }
      if (cmd === "transcript safe" || cmd === "transcript full") {
        s.transcriptScope=cmd.endsWith("full")?"full":"safe";
        await syncNative(s,ctx);
        return notifyUI(ctx,`Freehand transcript scope: ${s.transcriptScope}. The file is rewritten after the next turn.`,"info");
      }
      if (cmd === "skills full" || cmd === "skills catalog" || cmd === "skills off") {
        s.skillMode=cmd.endsWith("catalog")?"catalog":cmd.endsWith("off")?"off":"full";
        s.catalog=[]; s.promptReport=undefined;
        await syncNative(s,ctx);
        const nativeNote=s.skillMode==="off"?" Native prompt skill listing is disabled for this session (skill:// stays available); it takes effect at the next base-prompt rebuild, and the descriptive prompt omits skills immediately.":" Native prompt skill listing is left to OMP; a stale base prompt updates at the next rebuild.";
        return notifyUI(ctx,`Freehand skills: ${s.skillMode}. Applies at next user prompt.${nativeNote}`,"info");
      }
      if (cmd === "reminders" || cmd === "reminders status") return notifyUI(ctx,`Freehand reminders: ${s.reminders??"native"}. native leaves OMP todo reminders and mid-run nudges on; off disables both for this session via native overrides.`,"info");
      if (cmd === "reminders native" || cmd === "reminders off") {
        s.reminders=cmd.endsWith("off")?"off":"native";
        await syncNative(s,ctx);
        return notifyUI(ctx,`Freehand reminders: ${s.reminders}. ${s.reminders==="off"?"Native todo reminders and mid-run nudges disabled for this session.":"Native todo reminders left on."}`,"info");
      }
      if (cmd === "ttsr" || cmd === "ttsr status") return notifyUI(ctx,`Freehand TTSR: ${s.ttsr??"native"}. native leaves OMP stream rules on; off sets ttsr.enabled=false for this session.`,"info");
      if (cmd === "ttsr native" || cmd === "ttsr off") {
        s.ttsr=cmd.endsWith("off")?"off":"native";
        await syncNative(s,ctx);
        return notifyUI(ctx,`Freehand TTSR: ${s.ttsr}. ${s.ttsr==="off"?"Native stream rules disabled for this session.":"Native stream rules left on."}`,"info");
      }
      if (cmd === "intenttracing" || cmd === "intenttracing status") return notifyUI(ctx,`Freehand intent tracing: ${s.intentTracing??"native"}. native keeps OMP's per-call intent prompt; off sets tools.intentTracing=false for this session.`,"info");
      if (cmd === "intenttracing native" || cmd === "intenttracing off") {
        s.intentTracing=cmd.endsWith("off")?"off":"native";
        await syncNative(s,ctx);
        return notifyUI(ctx,`Freehand intent tracing: ${s.intentTracing}. ${s.intentTracing==="off"?"Native intent-tracing prompts disabled for this session.":"Native intent-tracing prompts left on."}`,"info");
      }
      if (cmd === "bashoutput" || cmd === "bashoutput status") return notifyUI(ctx,`Freehand bash output: ${s.bashOutput??"native"}. native keeps the shell minimizer and column cap; raw disables both for this session.`,"info");
      if (cmd === "bashoutput native" || cmd === "bashoutput raw") {
        s.bashOutput=cmd.endsWith("raw")?"raw":"native";
        await syncNative(s,ctx);
        return notifyUI(ctx,`Freehand bash output: ${s.bashOutput}. ${s.bashOutput==="raw"?"Shell minimizer and per-line column cap disabled for this session.":"Native shell output handling left on."}`,"info");
      }
      if (cmd === "autoprune" || cmd === "autoprune status") return notifyUI(ctx,`Freehand auto-prune: ${s.autoPrune??"native"}. native keeps OMP's cache-aware stale-read and useless-result pruning; off disables both for this session (only the model prunes).`,"info");
      if (cmd === "autoprune native" || cmd === "autoprune off") {
        s.autoPrune=cmd.endsWith("off")?"off":"native";
        await syncNative(s,ctx);
        return notifyUI(ctx,`Freehand auto-prune: ${s.autoPrune}. ${s.autoPrune==="off"?"OMP read-supersede and useless-result pruning disabled for this session.":"Native cache-aware pruning left on."}`,"info");
      }
      if (cmd === "meterstyle" || cmd === "meterstyle status") return notifyUI(ctx,`Freehand meter style: ${s.meterStyle??"percent"}. freehand selects the FreeHand-style meter; percent keeps the compact percent format.`,"info");
      if (cmd === "meterstyle freehand" || cmd === "meterstyle percent") {
        s.meterStyle=cmd.endsWith("freehand")?"freehand":"percent";
        return notifyUI(ctx,`Freehand meter style: ${s.meterStyle}. Applies to subsequent meter lines.`,"info");
      }
      if (cmd === "edittiming" || cmd === "edittiming status") return notifyUI(ctx,`Freehand edit timing: ${s.editTiming??"immediate"}. immediate applies saved edits before the next request; cache-aware defers them to a cache-safe boundary.`,"info");
      if (cmd === "edittiming immediate" || cmd === "edittiming cache-aware") {
        s.editTiming=cmd.endsWith("cache-aware")?"cache-aware":"immediate";
        return notifyUI(ctx,`Freehand edit timing: ${s.editTiming}. Applies to subsequent requests.`,"info");
      }
      if (cmd === "prompt") return notifyUI(ctx,JSON.stringify(rt(s).descriptive??s.promptReport??{mode:s.skillMode,promptMode:s.promptMode,status:"not-prepared-yet"},null,2),"info");
      if (cmd === "prompt context on" || cmd === "prompt context off") {
        s.promptProjectContext=cmd.endsWith("on");
        return notifyUI(ctx,`Descriptive prompt project/user context: ${s.promptProjectContext?"kept":"omitted"}. Applies at next user prompt.`,"info");
      }
      if (cmd === "prompt raw" || cmd === "prompt freehand" || cmd === "prompt minimal" || cmd === "prompt normal" || cmd === "prompt descriptive") {
        s.promptMode=cmd.slice(7) as PromptMode;
        s.promptReport=undefined;
        await syncNative(s,ctx);
        return notifyUI(ctx,`Freehand prompt: ${s.promptMode}. Applies at next user prompt; project and runtime metadata retained. Freehand and raw relax recognized stock tactics only. An explicitly launched native-minimal template takes precedence; restart without that template to return to stock.`,"info");
      }

      if (cmd === "reset") {
        const edits=readEdits(ctx.sessionManager.getBranch());
        if(s.transcriptBusy)return notifyUI(ctx,"A context edit operation is in progress.","warning");
        if(s.transcript)discardTranscript(s);
        if(edits.size)await pi.appendEntry(BATCH_ENTRY,{edits:[...edits.keys()].map(id=>({id,replacement:null} satisfies Edit))});
        s.editedIds=undefined;
        return notifyUI(ctx,`Cleared ${edits.size} branch edits.`,"info");
      }
      notifyUI(ctx,"Usage: /freehand (settings) · /freehand menu | agents [main|all|names] | status | off | context | hybrid | tools | tools native | tools hybrid | tools bash | tools custom <names> | dynamic status | dynamic allow <names> | dynamic off | telemetry auto | telemetry manual | telemetry adaptive | skills full | skills catalog | reminders native/off | ttsr native/off | intentTracing native/off | bashOutput native/raw | autoPrune native/off | meterStyle freehand/percent | editTiming immediate/cache-aware | prompt raw | prompt freehand | prompt minimal | prompt normal | prompt | meter details | transcript edit | transcript range [<firstGroup> <lastGroup>] | transcript rollback | completion | completion set <JSON argv> | completion off | image attach [path] | effort off | effort <ceiling> | memory | memory native | memory lean | profile save | profile save model | profile apply | profile status | profile forget | pulse | discovery | resources | resources tree | compaction | interventions | breakdown | edits status | edits pause | edits resume | assistant status | assistant on | assistant off | reset | settings | presets | guide | explain","warning");
  }
  pi.registerCommand("freehand",{description:commandDescription,async handler(args,ctx){
    try{await handleCommand(args,ctx);}catch(e){notifyUI(ctx,`Freehand command failed: ${String(e)}`,"warning");}
    finally{const active=get(ctx);if(active){refreshStatus(ctx,active);await refreshPulse(ctx,active);}}
  }});
}
