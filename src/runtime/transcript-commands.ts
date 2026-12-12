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
import type { Runtime, FileRuntime } from "./context.ts";

export function createTranscriptCommands(R: Runtime) {
  const pi = R.pi;
  const native = R.native;
  const completionCheck = R.completionCheck;
  const isMainAgent = R.isMainAgent;
  const get = R.get;
  const rt = R.rt;
  const apply = (...a: unknown[]) => R.apply(...a);
  const fileStat = (...a: unknown[]) => R.fileStat(...a);
  const transactionOwner = (...a: unknown[]) => R.transactionOwner(...a);
  const rawMessagesFor = (...a: unknown[]) => R.rawMessagesFor(...a);
  const stageAndAppendTransaction = (...a: unknown[]) => R.stageAndAppendTransaction(...a);
  const refreshMeasurement = (...a: unknown[]) => R.refreshMeasurement(...a);
  const writeTranscript = (...a: unknown[]) => R.writeTranscript(...a);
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
  return { transcriptCommandGuard, editableTranscriptDoc, transcriptFileStillCurrent, transcriptChangeSummary, applyTranscriptCommand, transcriptEditCommand, transcriptGroupChoices, pickTranscriptGroup, transcriptRangeSummary, transcriptRangeCommand, transcriptRollbackCommand, meterDetailsCommand, completionCommand, imageAttachCommand };
}
