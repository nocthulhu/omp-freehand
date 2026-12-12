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
import type { Runtime, HookCtx } from "./context.ts";

export function createTransactions(R: Runtime) {
  const pi = R.pi;
  const native = R.native;
  const isMainAgent = R.isMainAgent;
  const get = R.get;
  const rt = R.rt;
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
  return { transactionOwner, branchMessages, rawMessagesFor, applyToolOverlay, projectVisible, measureTransaction, stageAndAppendTransaction, settleTransaction, rollbackLatestTransaction, refreshMeasurement, reviewRecoveredTransaction };
}
