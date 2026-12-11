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
import type { Runtime } from "./context.ts";

export function createGrants(R: Runtime) {
  const pi = R.pi;
  const native = R.native;
  const OMP_NOTES_TOOLS = R.OMP_NOTES_TOOLS;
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
  return { registeredNames, dynamicStatus, nativeContextStatus, revokeDynamic, activateDynamic, ompSessionTools, toolStatus, memoryStatus, effortStatus };
}
