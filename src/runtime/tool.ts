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

export function createContextTool(R: Runtime) {
  const pi = R.pi;
  const z = R.z;
  const native = R.native;
  const get = R.get;
  const pulseOptions = (...a: unknown[]) => R.pulseOptions(...a);
  const reclaimableReport = (...a: unknown[]) => R.reclaimableReport(...a);
  const reply = (...a: unknown[]) => R.reply(...a);
  const nativeContextStatus = (...a: unknown[]) => R.nativeContextStatus(...a);
  const activateDynamic = (...a: unknown[]) => R.activateDynamic(...a);
  const effortStatus = (...a: unknown[]) => R.effortStatus(...a);
  const UNHANDLED = Symbol("freehand-unhandled");
  type ExecCtx = { s: State; ctx: any; params: any; signal: any; offset: number; branch?: any[]; savedEdits?: Map<string, string>; edits?: Map<string, string> };
  function register(mode:"essential"|"discoverable") {
    if (R.registered) return;
    // Detect a previously loaded Freehand when OMP exposes its native inventory.
    if(typeof pi.getAllTools==="function"&&pi.getAllTools().some(t=>t?.name===TOOL))throw new Error("Duplicate Freehand tool detected. Load either the plugin or standalone extension, not both.");
    R.registeredLoadMode=mode;
  const handleInfoActions = async (ec: ExecCtx) => {
    const { s, ctx, params, signal } = ec;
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
    return UNHANDLED;
  };
  const handleEffort = async (ec: ExecCtx) => {
    const { s, ctx, params, signal } = ec;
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
    return UNHANDLED;
  };
  const handlePromptSkills = async (ec: ExecCtx) => {
    const { s, ctx, params, offset } = ec;
        if (params.action === "prompt") return reply(JSON.stringify(s.promptReport??{mode:s.skillMode,promptMode:s.promptMode,status:"not-prepared-yet"},null,2));
        if (params.action === "skills") {
          const query=(params.query??"").trim().toLowerCase();
          const words=query.split(/\s+/).filter(Boolean);
          const rows=s.catalog.map(row=>({row,score:words.reduce((n,w)=>n+(row.name.toLowerCase().includes(w)?3:row.description.toLowerCase().includes(w)?1:0),0)})).filter(r=>!words.length||r.score>0).sort((a,b)=>b.score-a.score).map(r=>r.row);
          return reply(JSON.stringify({mode:s.skillMode,status:s.promptReport?.status??"not-prepared",query,total:rows.length,offset,results:rows.slice(offset,offset+12),note:"Only verified catalog entries from the main prompt. Skill descriptions are metadata; read the actual skill through the native read tool before use."},null,2));
        }
        if (params.action === "breakdown") return reply(JSON.stringify(await breakdown(ctx), null, 2));

    return UNHANDLED;
  };
  const handleBranchActions = async (ec: ExecCtx) => {
    const { s, ctx, params, signal, offset, branch, savedEdits, edits } = ec;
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
    return UNHANDLED;
  };
  const handleInspectMeter = async (ec: ExecCtx) => {
    const { s, ctx, params, signal, offset, branch, savedEdits, edits } = ec;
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
    return UNHANDLED;
  };
  const handleResetRestore = async (ec: ExecCtx) => {
    const { s, ctx, params, signal, branch, savedEdits } = ec;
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
    return UNHANDLED;
  };
  const handleBatchDrop = async (ec: ExecCtx) => {
    const { s, ctx, params, signal, branch, savedEdits, edits } = ec;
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
    return UNHANDLED;
  };
  const handleSingleEdit = async (ec: ExecCtx) => {
    const { s, ctx, params, signal, offset, branch, savedEdits, edits } = ec;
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
  };
    pi.registerTool({
      name: TOOL, label: "Freehand Context", loadMode: R.registeredLoadMode,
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
        const offset = Number.isFinite(params.offset) ? Math.max(0, Math.floor(params.offset!)) : 0;
        const ec = { s, ctx, params, signal, offset };
        const r1 = await handleInfoActions(ec); if (r1 !== UNHANDLED) return r1;
        const r2 = await handleEffort(ec); if (r2 !== UNHANDLED) return r2;
        const r3 = await handlePromptSkills(ec); if (r3 !== UNHANDLED) return r3;
        const branch = ctx.sessionManager.getBranch();
        const savedEdits = readEdits(branch);
        const edits = s.editsPaused ? new Map<string,string>() : new Map([...savedEdits].filter(([id])=>!s.ambiguousIds?.has(id)));
        const full = { ...ec, branch, savedEdits, edits };
        const r4 = await handleBranchActions(full); if (r4 !== UNHANDLED) return r4;
        const r5 = await handleInspectMeter(full); if (r5 !== UNHANDLED) return r5;
        const r6 = await handleResetRestore(full); if (r6 !== UNHANDLED) return r6;
        const r7 = await handleBatchDrop(full); if (r7 !== UNHANDLED) return r7;
        return handleSingleEdit(full);
      },
    });
    R.registered = true;
  }
  return { register };
}
