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

export function createTurnHooks(R: Runtime) {
  const pi = R.pi;
  const isolatedSessions = R.isolatedSessions;
  const native = R.native;
  const isMainAgent = R.isMainAgent;
  const get = R.get;
  const rt = R.rt;
  const rebuildNext = R.rebuildNext;
  const refreshStatus = (...a: unknown[]) => R.refreshStatus(...a);
  const refreshPulse = (...a: unknown[]) => R.refreshPulse(...a);
  const telemetryMode = (...a: unknown[]) => R.telemetryMode(...a);
  const meterDue = (...a: unknown[]) => R.meterDue(...a);
  const hasToolCalls = (...a: unknown[]) => R.hasToolCalls(...a);
  const reminderState = (...a: unknown[]) => R.reminderState(...a);
  const reminderSettingsFor = (...a: unknown[]) => R.reminderSettingsFor(...a);
  const cacheColdNow = (...a: unknown[]) => R.cacheColdNow(...a);
  const pulseOptions = (...a: unknown[]) => R.pulseOptions(...a);
  const adaptiveAlertKeyOf = (...a: unknown[]) => R.adaptiveAlertKeyOf(...a);
  const reminderPlan = (...a: unknown[]) => R.reminderPlan(...a);
  const claimReminders = (...a: unknown[]) => R.claimReminders(...a);
  const syncNative = (...a: unknown[]) => R.syncNative(...a);
  const contextReading = (...a: unknown[]) => R.contextReading(...a);
  const reply = (...a: unknown[]) => R.reply(...a);
  const rejectionReason = (...a: unknown[]) => R.rejectionReason(...a);
  const refreshOmpNotes = (...a: unknown[]) => R.refreshOmpNotes(...a);
  const timedToolEdits = (...a: unknown[]) => R.timedToolEdits(...a);
  const apply = (...a: unknown[]) => R.apply(...a);
  const revokeDynamic = (...a: unknown[]) => R.revokeDynamic(...a);
  const ompSessionTools = (...a: unknown[]) => R.ompSessionTools(...a);
  const effortStatus = (...a: unknown[]) => R.effortStatus(...a);
  const restoreProfile = (...a: unknown[]) => R.restoreProfile(...a);
  const retarget = (...a: unknown[]) => R.retarget(...a);
  const rebuiltPrompt = (...a: unknown[]) => R.rebuiltPrompt(...a);
  const observeCleanupOpportunity = (...a: unknown[]) => R.observeCleanupOpportunity(...a);
  const fileStat = (...a: unknown[]) => R.fileStat(...a);
  const rawMessagesFor = (...a: unknown[]) => R.rawMessagesFor(...a);
  const applyToolOverlay = (...a: unknown[]) => R.applyToolOverlay(...a);
  const stageAndAppendTransaction = (...a: unknown[]) => R.stageAndAppendTransaction(...a);
  const settleTransaction = (...a: unknown[]) => R.settleTransaction(...a);
  const rollbackLatestTransaction = (...a: unknown[]) => R.rollbackLatestTransaction(...a);
  const refreshMeasurement = (...a: unknown[]) => R.refreshMeasurement(...a);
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
  return { ensureTranscriptPath, adoptPending, writeTranscript, toolResultBatchKey, skillRegistryRows };
}
