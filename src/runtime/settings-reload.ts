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

export function createSettingsReload(R: Runtime) {
  const options = R.options;
  const isolatedSessions = R.isolatedSessions;
  const native = R.native;
  const get = R.get;
  const sessionPresets = R.sessionPresets;
  const rebuildNext = R.rebuildNext;
  const withSettingsWriteLock = R.withSettingsWriteLock;
  const customPresets = (...a: unknown[]) => R.customPresets(...a);
  const targetPreset = (...a: unknown[]) => R.targetPreset(...a);
  const resetUI = (...a: unknown[]) => R.resetUI(...a);
  const telemetryMode = (...a: unknown[]) => R.telemetryMode(...a);
  const promptRouting = (...a: unknown[]) => R.promptRouting(...a);
  const apply = (...a: unknown[]) => R.apply(...a);
  const retarget = (...a: unknown[]) => R.retarget(...a);
  const handleRulesCommand = (...a: unknown[]) => R.handleRulesCommand(...a);
  const handlePresetCommand = (...a: unknown[]) => R.handlePresetCommand(...a);
  const handleCommand = (...a: unknown[]) => R.handleCommand(...a);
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
      const applied=active?`Saved/native preferences applied; requested discovery=${loadMode(next.preferences)} (registered=${R.registeredLoadMode}; restart if different). Session-only changes replaced.`:"Saved preferences applied: this session now runs stock OMP.";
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
    scan(R.liveAgentScope,"agents");
    scan(R.liveModelRules,"models");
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
    const diagnostics=[...await diagnoseRules(ctx,{...prefs,...(R.liveAgentScope?{agents:R.liveAgentScope}:{}),...(R.liveModelRules?{models:R.liveModelRules}:{})}),...sharedRoleWarnings(prefs,inventory)];
    const opts:WorkspaceActionOptions={
      snapshot,
      inventory,
      active,
      liveAgents:R.liveAgentScope,
      liveModels:R.liveModelRules,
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
  return { commandDescription, reloadPluginSettings, diagnoseRules, activePinMap, staleLiveRuleReferences, MANAGER_DOC_KEYS, ignoredManagerDocs, detectRemovedPresets, commitManagerResult, sharedRoleWarnings, buildWorkspaceOptions, finishWorkspaceResult, openWorkspace, savePluginSettings, managePresetsPage, sessionPreferences };
}
