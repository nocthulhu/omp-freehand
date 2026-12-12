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

export type AgentContext = {agent?:{kind?:string;name?:string};sessionManager?:{getSessionId?():string|null}};
export type FileRuntime = {appliedToolEdits?:Map<string,string>;path?:string; pathKind?:"native"|"temp"; localUrl?:string|null; lastDoc?:TranscriptDoc; written?:unknown[]; status?:string|null; raw?:unknown[]; writtenStat?:{size:number;mtimeMs:number}; adoptedStat?:{size:number;mtimeMs:number}; meterCache?:{turn:number;text:string|null}; lastMeterTurnIndex?:number; lastMeterObservedTurn?:number; meterRun?:number; lastMeterRun?:number; pendingMeter?:boolean; activeTurn?:number; descriptive?:DescriptiveReport; buildCache?:TranscriptBuildCache; pendingTransaction?:{owner:string;id:string}; lastMeasurement?:ContextEditMeasurement&{transactionId?:string;source?:string;at?:number}; recoveryChecked?:boolean; deferred?:boolean; lastRequestModel?:string|null; lastRequestAt?:number; reminder?:FreehandReminderState; reminderSettings?:ResolvedReminderSettings; reminderBatch?:{key:string;result:Promise<{additionalContext:string}|undefined>}; footerActionable?:boolean};
export type HookCtx = { cwd?: string; agent?: { kind?: string }; model?: { provider?: string; id?: string; api?: string; cost?: { input?: number; cacheRead?: number; cacheWrite?: number } }; localProtocolOptions?: NativeContext["localProtocolOptions"]; sessionManager: { getSessionId?(): string | null; getBranch(): unknown[]; getHeader?(): { timestamp?: unknown } | null } };
export type Runtime = {
  pi: any; z: any; options: any; native: any; completionCheck: any;
  states: Map<string, any>; sessionAgents: Map<string, any>; isolatedSessions: Map<string, any>; sessionPresets: Map<string, string>;
  runtimes: WeakMap<any, any>; rebuildNext: Set<string>;
  registeredLoadMode: "essential"|"discoverable"; registered: boolean;
  liveAgentScope: string|null; liveModelRules: string|null;
  get: (ctx: any) => any; isMainAgent: (ctx: any) => boolean; rt: (s: any) => any;
  [key: string]: any;
};
// All sessions in this OMP process write the same user plugin settings file.
// Serialize the read-review-write/commit critical section so two managers cannot
// interleave a stale read with a write. This is optimistic serialization, not a
// native compare-and-swap: the post-review conflict re-read is the real guard.
// Module-scoped because the settings file is process-wide, one per OMP process.
let settingsWriteChain:Promise<unknown>=Promise.resolve();
export function withSettingsWriteLock<T>(fn:()=>Promise<T>):Promise<T>{
  const run=settingsWriteChain.then(fn,fn);
  // Keep the chain alive regardless of outcome; callers handle their own errors.
  settingsWriteChain=run.then(()=>undefined,()=>undefined);
  return run;
}
export function createRuntime(pi: any, options: any): Runtime {
  const runtimes = new WeakMap<any, any>();
  const sessionAgents = new Map<string, any>();
  const states = new Map<string, any>();
  const get = (ctx: any) => {
    const id = ctx?.sessionManager?.getSessionId?.();
    if(!id) return undefined;
    const known = sessionAgents.get(id);
    if(!known || known.kind !== ctx?.agent?.kind) return undefined;
    const name = typeof ctx?.agent?.name === "string" ? ctx.agent.name.trim().toLowerCase() : undefined;
    if(known.kind === "sub" && known.name !== name) return undefined;
    return states.get(id);
  };
  const isMainAgent = (ctx: any) => ctx?.agent?.kind === "main";
  const rt = (s: any) => { let r=runtimes.get(s); if(!r){r={};runtimes.set(s,r);} return r; };
  return {
    pi, z: pi.zod, options, get, isMainAgent, rt, states, sessionAgents, runtimes,
    isolatedSessions: new Map(), sessionPresets: new Map(),
    rebuildNext: new Set(),
    registeredLoadMode: "essential", registered: false, liveAgentScope: null, liveModelRules: null,
    native: options.nativeAdapter?.() ?? createNativeAdapter(),
    completionCheck: createCompletionCheck(),
  };
}
