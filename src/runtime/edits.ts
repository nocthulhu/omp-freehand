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

export function createUsageEdits(R: Runtime) {
  const native = R.native;
  const get = R.get;
  const rt = R.rt;
  const apply = (...a: unknown[]) => R.apply(...a);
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
  return { usageReading, contextReading, reply, rejectionReason, OMP_NOTES_TOOLS, readOmpNotes, refreshOmpNotes, timedToolEdits };
}
