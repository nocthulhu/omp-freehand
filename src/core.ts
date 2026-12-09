import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, lstatSync, unlinkSync, rmdirSync, mkdirSync, renameSync, readdirSync, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, isAbsolute, dirname } from "node:path";

import { PLUGIN_NAME, PRESETS, readNativeSettings, effectiveUi, loadMode, mergePreferences } from "./settings.ts";
import { resolveProfilePath, uiAvailable, compatibility } from "./compat.ts";
import { prepareCached } from "./perf.ts";
import { safeText, updateStatus, clearUI, updateUiPulse, choose, confirmUI, controlCenter, notifyUI } from "./ui.ts";
import { TOOL, ENTRY, KEEP, MEMORY_TOOLS, isRestricted, validateCustomTools, BATCH_ENTRY, EFFORTS, isEffort, modelKey, effortChoices, readProfile, saveProfile, sampleTurn, liveReport, breakdown } from "./common.ts";
import type { Profile, Edit, Result, PromptMode, Effort, AssistantRow, State, SavedProfile } from "./common.ts";
import { isResult, textOf, searchRecordedText, textOnly, readEdits, scanContextBranch, digest, markerFor, ASSISTANT_ID, assistantIdentity, assistantBlocks, recordedAssistants, assistantAllowed, assistantCandidates, replayBytes, assistantInspect, eligible, archivedResults, historySearch, outputDiscovery, cacheAwareness, contextGroups, discardTranscript, exportTranscript, prepareTranscriptEdits } from "./context.ts";
import { usageFrom, resourceLedger, treeResources, footer, reclaimableSummary, shouldAlertPulse } from "./resources.ts";
import { operationHelp, modelDiscovery } from "./capabilities.ts";
import { prepareCatalog, prepareSelectedTactics } from "./prompt.ts";
import { readInterventionSettings } from "./interventions.ts";

export default function freehand(pi: ExtensionAPI, options: {nativeSettings?:boolean;readSettings?:(name:string,cwd:string)=>Promise<unknown>;resolvePath?:typeof resolveProfilePath} = {}) {
  if(typeof pi?.on!=="function"||typeof pi?.registerCommand!=="function"||typeof pi?.registerTool!=="function"||typeof pi?.getActiveTools!=="function"||typeof pi?.setActiveTools!=="function"||!pi.zod)return;
  let registeredLoadMode:"essential"|"discoverable"="essential";
  const z = pi.zod;
  const states = new Map<string, State>();
  let registered = false;
  const get = (ctx: any) => ctx?.agent?.kind === "main" ? states.get(ctx.sessionManager.getSessionId()) : undefined;
  const telemetryMode = (s: State): "ui" | "auto" | "adaptive" | "manual" => s.uiPrefs?.uiTelemetry ? "ui" : s.autoTelemetry ? "auto" : s.uiPrefs?.adaptiveTelemetry ? "adaptive" : "manual";
  async function contextPressure(ctx: { getContextUsage?: () => unknown } | null | undefined): Promise<number | null> {
    try {
      if (typeof ctx?.getContextUsage !== "function") return null;
      const usage = await ctx.getContextUsage();
      if (!usage || typeof usage !== "object") return null;
      const { percent: reported, tokens: rawTokens, contextWindow: rawWindow } = usage as { percent?: unknown; tokens?: unknown; contextWindow?: unknown };
      if (typeof reported === "number" && Number.isFinite(reported)) return reported;
      if (typeof rawTokens !== "number" || typeof rawWindow !== "number" || !Number.isFinite(rawTokens) || !Number.isFinite(rawWindow) || rawWindow <= 0) return null;
      const computed = 100 * rawTokens / rawWindow;
      return Number.isFinite(computed) ? computed : null;
    } catch { return null; }
  }
  const reply = (text: string) => ({content: [{type: "text" as const, text}], details: {}});

  async function apply(s: State, profile: Profile, requestedCustom?:string[]) {
    // Keep the full pre-filter native selection across all restricted profiles.
    // Never discover/activate tools that were absent from this baseline.
    const original = isRestricted(s.profile) ? s.original.slice() : pi.getActiveTools().filter(t=>t!==TOOL);
    const custom=requestedCustom===undefined?s.customTools:validateCustomTools(requestedCustom);
    let native=original;
    if(profile==="hybrid") native=original.filter(t=>KEEP.has(t)||(s.memoryMode==="native"&&MEMORY_TOOLS.has(t)));
    if(profile==="bash") native=original.filter(t=>t==="bash");
    if((profile==="hybrid"||profile==="bash")&&!native.includes("bash")) throw new Error("Bash is unavailable; refusing restricted Bash-based mode.");
    if(profile==="custom") {
      if(!custom?.length) throw new Error("No custom toolset. Use /freehand tools custom <comma-separated exact tool names>.");
      const missing=custom.filter(t=>!original.includes(t));
      if(missing.length) throw new Error(`Tools not in the native baseline: ${missing.join(", ")}. Selection unchanged.`);
      native=original.filter(t=>custom.includes(t));
    }
    const desired=profile === "off" ? native : [...native, TOOL];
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
    const required=["context_notes","new_context","read","grep"];
    let active:string[];
    try {const tools=pi.getActiveTools();if(!Array.isArray(tools))throw new Error("selection unavailable");active=tools;} catch {
      return {status:"selection-unknown",required,selected:null,missing:null,authorizedInactive:null,note:"Native context settings and availability are unknown. No compaction or settings change performed."};
    }
    const selected=required.filter(t=>active.includes(t)), missing=required.filter(t=>!active.includes(t));
    let authorizedInactive:string[]|null=null;
    try {const d=dynamicStatus(s,ctx);if(d.registryAvailable)authorizedInactive=missing.filter(t=>d.available.includes(t));} catch { /* no authorization inferred */ }
    return {status:missing.length?"prerequisites-not-selected":"prerequisites-selected",required,selected,missing,authorizedInactive,
      effectivePolicy:"not-inspected",note:"OMP v19.4.9 requires all four effective tools and native Notes-backed context windows setting for rollover. Selection is not proof of effective exposure or settings. If available and appropriate, use native context_notes then new_context directly; native read/grep can recover history://current/full. No need to compact routinely. Ask the user to use native settings if capability is absent; only existing exact dynamic grants can enable hidden tools. No settings writes, compaction, veto, or retry performed by Freehand."};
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
  function toolStatus(s:State) {
    return {profile:s.profile,baseline:s.original,active:pi.getActiveTools(),customTools:s.customTools??null,
      scope:"Main-agent direct tool exposure only. Bash mode keeps Bash and freehand_context; custom mode keeps exact selected native tools plus freehand_context. Native mounted commands, host-injected tools and permissions are unchanged. Memory mode adds tools only in hybrid; explicitly include memory tools in custom."};
  }

  function memoryStatus(s: State) {
    return {mode:s.memoryMode, profile:s.profile,
      baseline:s.original.filter(t=>MEMORY_TOOLS.has(t)),
      active:pi.getActiveTools().filter(t=>MEMORY_TOOLS.has(t)),
      scope:"Main-agent top-level tool selection only; applies to hybrid. Native mounted commands are separate; direct memory tools must be included in custom mode. No backend, retention, scoping or permission settings are changed."};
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
      description: "Optional Freehand controls: inspect/groups locate old results; history/recall/output recover evidence; shorten/drop/restore edit reversible context. Use drop (single id or batch ids) or shorten when a [FH pulse] flags reclaimable hotspots or right after a model switch (cold cache); use recall for original evidence. pulse/meter report resources; skills/models/effort/tools expose capabilities. Freehand is optional; help (query=topic or action) has details, including batch edits. Edits may affect cache; unknown usage is not zero. Preserve user/project constraints; delegate when useful.",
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
          return reply(await footer(ctx,s));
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
            // The v19.4.9 host uses session.setThinkingLevel(level), persist=false by default.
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
            ...(params.action === "inspect" ? {reclaimable: reclaimableSummary(s, edits), total: rows.length, offset, pageSize:25, returned:rows.slice(offset,offset+25).length, nextOffset:offset+25<rows.length?offset+25:null, results: rows.slice(offset,offset+25)} : {}),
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
            if((one&&many)||(!one&&!many)|| (many&&(many.length>25||many.some(x=>typeof x!=="string"||!x.trim())||new Set(many).size!==many.length))) return reply("Supply id or 1–25 distinct exact IDs, not both.");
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
          if (ids.length > 25 || ids.some(x => typeof x !== "string" || !x.trim()) || new Set(ids).size !== ids.length) return reply("Supply 1–25 distinct exact IDs, not both.");
          if (ids.some(id => ASSISTANT_ID.test(id))) return reply("Assistant messages do not support drop; use shorten, recall or restore.");
          const active = new Map(s.active.map(m => [m.toolCallId, m]));
          for (const id of ids) {
            const current = active.get(id);
            const originals = branch.filter(e => e.type === "message" && isResult(e.message) && e.message.toolCallId === id);
            if (!current || !eligible(s).includes(current) || originals.length > 1) return reply(`Choose an active text-only tool result with an unambiguous ID: ${id}`);
            if (markerFor(id).length >= (edits.get(id)?.length ?? textOf(current).length)) return reply(`Replacement would not reduce visible text: ${id}`);
          }
          s.transcriptBusy = true;
          try {
            if (s.transcript) discardTranscript(s);
            await pi.appendEntry(BATCH_ENTRY, { edits: ids.map(id => ({ id, replacement: markerFor(id) } satisfies Edit)) });
            const set = s.editedIds ??= new Set();
            for (const id of ids) set.add(id);
            return reply(`Dropped ${ids.length} tool results in one reversible batch: ${ids.join(", ")}.`);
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
          return reply("Saved for subsequent requests; raw history and tool pairing preserved.");
        } finally {s.transcriptBusy=false;}
      },
    });
    registered = true;
  }

  function scopedRows(saved:SavedProfile):SavedProfile[] {
    const {modelProfiles,...primary}=saved;
    return [primary,...(modelProfiles??[])];
  }
  async function restoreProfile(s:State,ctx:any,saved:SavedProfile|null) {
    const legacy=saved?.onlyModel?scopedRows(saved).find(row=>row.onlyModel===modelKey(ctx)):saved;
    const selected=mergePreferences<SavedProfile>(legacy,!!saved?.onlyModel&&!legacy,s.nativeSettings?.preferences??{});
    // Discard a transient export before changing its owning profile. Historical edits
    // remain in the branch journal; off mode does not apply those edits.
    discardTranscript(s);
    s.active=[];s.assistantRows=undefined;s.assistantDiagnostics=undefined;s.assistantReplay=undefined;s.assistantApplied=0;s.layout=undefined;s.ambiguousIds=undefined;s.editedIds=undefined;s.catalog=[];s.promptReport=undefined;s.lastFooter=undefined;
    s.promptCache=undefined;
    const pref=s.nativeSettings?.preferences??{};
    if(pref.contextEditing==="paused"||pref.contextEditing==="enabled")s.editsPaused=pref.contextEditing==="paused";
    s.uiPrefs=effectiveUi(pref);
    s.memoryMode=selected?.memoryMode??"lean";s.promptMode=selected?.promptMode??"normal";
    s.skillMode=selected?.skillMode??"full";s.autoTelemetry=selected?.autoTelemetry??false;
    if(s.uiPrefs.uiTelemetry)s.autoTelemetry=false;
    s.effortGrant=undefined;s.customTools=selected?.customTools;
    const g=selected?.effortGrant;
    if(selected?.profile!=="off" && g && g.modelKey===modelKey(ctx) && isEffort(pi.getThinkingLevel()) && effortChoices(ctx).some(e=>EFFORTS.indexOf(e)<=EFFORTS.indexOf(g.ceiling))) s.effortGrant=g;
    try {await apply(s,selected?.profile??(saved?.onlyModel?"off":"context"));}
    catch(e) {
      s.memoryMode="lean";s.promptMode="normal";s.skillMode="full";s.autoTelemetry=false;s.effortGrant=undefined;s.customTools=undefined;
      notifyUI(ctx,`Saved profile could not be applied; falling back to ${saved?.onlyModel?"off":"context-only"}: ${String(e)}`,"warning");
      await apply(s,saved?.onlyModel?"off":"context");
    }
    s.lastModel=modelKey(ctx);
  }
  pi.on("session_start", async (_event,ctx) => {
    if (ctx?.agent?.kind !== "main") return;
    const id = ctx.sessionManager.getSessionId();
    const original = pi.getActiveTools().filter(t => t !== TOOL);
    const s: State = {memoryMode:"lean",promptMode:"normal",skillMode:"full",catalog:[],profile:"off", original, active:[], started:Date.now(), samples:[], observedTurns:0, autoTelemetry:false, telemetryPrepared:0};
    states.set(id,s);
    const profileLocation=await (options.resolvePath??resolveProfilePath)();
    s.profileLocation=profileLocation;
    s.nativeSettings=await readNativeSettings(ctx.cwd,options.nativeSettings===true,options.readSettings);
    s.uiPrefs=effectiveUi(s.nativeSettings.preferences);
    try {register(loadMode(s.nativeSettings.preferences));} catch(e){states.delete(id);notifyUI(ctx,`Freehand startup refused: ${String(e)}`,"warning");return;}
    let saved:SavedProfile|null=null;
    try {saved=readProfile(profileLocation.path);} catch(e) {notifyUI(ctx,`Freehand profile ignored: ${String(e)}`,"warning");}
    if(s.nativeSettings.ignored.length)notifyUI(ctx,`Freehand: invalid native preferences ignored (${s.nativeSettings.ignored.join(", ")}); /freehand doctor`,"warning");
    if(options.nativeSettings&&s.nativeSettings.status!=="native")notifyUI(ctx,"Freehand: native plugin settings unavailable; using scoped legacy preferences. /freehand doctor", "warning");
    s.savedScope=saved?.onlyModel?saved:undefined;
    await restoreProfile(s,ctx,saved);
    updateStatus(ctx,s,modelKey(ctx));
    if(!s.uiPrefs?.quietStartup)notifyUI(ctx,`Freehand v40: ${s.profile}; effort=${s.effortGrant?.ceiling??"off"}. /freehand`,"info");
  });
  function clearTransient(ctx: any) { const s=get(ctx); if(s) {s.interventionCounts=undefined;try{discardTranscript(s);}catch{/* temporary file may need manual cleanup */} s.active=[];s.assistantRows=undefined;s.assistantGrant=undefined;s.assistantDiagnostics=undefined;s.assistantReplay=undefined;s.assistantRecovery=undefined;s.assistantApplied=0;s.layout=undefined;s.ambiguousIds=undefined;s.editedIds=undefined; s.samples=[]; s.observedTurns=0; s.telemetryPrepared=0; s.lastFooter=undefined; s.coldCachePending=undefined; s.lastAlertKey=undefined; s.catalog=[]; s.promptReport=undefined; s.promptCache=undefined; s.effortGrant=undefined; clearUI(ctx,s); updateStatus(ctx,s,modelKey(ctx));}else if(ctx?.agent?.kind==="main")clearUI(ctx); }
  // Observation only. These public events are not cancellation hooks.
  for(const name of ["ttsr_triggered","todo_reminder","auto_compaction_start","auto_retry_start"] as const) {
    pi.on(name, (_event,ctx) => {
      const s=get(ctx);if(!s||s.profile==="off")return;
      const counts=s.interventionCounts??={};
      counts[name]=(counts[name]??0)+1;
      if(name==="auto_compaction_start") {
        const perf=s.perf??={promptHits:0,promptMisses:0,promptBypasses:0,contextScans:0,contextMessages:0,branchEntries:0};
        const totalCalls=Object.values(perf.actions??{}).reduce((a,b)=>a+b,0);
        if(totalCalls===0&&reclaimableSummary(s).reclaimableChars>=2000)perf.missedOpportunities=(perf.missedOpportunities??0)+1;
      }
    });
  }
  pi.on("session_clear", (_event,ctx) => clearTransient(ctx));
  pi.on("session_switch", (_event,ctx) => clearTransient(ctx));
  pi.on("session_branch", (_event,ctx) => clearTransient(ctx));
  pi.on("session_tree", (_event,ctx) => clearTransient(ctx));
  // Observe successful compaction only: never register a pre-compact veto,
  // change compaction policy, or invoke a nested compaction from a tool.
  pi.on("session_compact", (_event,ctx) => {
    const s=get(ctx);
    if(!s) return;
    s.active=[];s.assistantRows=undefined;s.assistantDiagnostics=undefined;s.assistantReplay=undefined;s.assistantApplied=0;s.layout=undefined;s.ambiguousIds=undefined;s.editedIds=undefined;
    s.lastFooter=undefined;
    s.coldCachePending=undefined;
    s.lastAlertKey=undefined;
    try {discardTranscript(s);} catch {notifyUI(ctx,"Freehand: temporary transcript cleanup failed; discard it before exporting again.","warning");}
    // Preserve model-specific effort, profile, catalog, usage, and branch journal.
  });
  pi.on("agent_view_changed", (event, ctx) => { const s = get(ctx); if (!s) return; if (event?.agentId) { clearUI(ctx, s); return; } updateStatus(ctx, s, modelKey(ctx)); });
  pi.on("session_shutdown", (_event,ctx) => {
    const s=get(ctx);
    if(!s) return;
    try {discardTranscript(s);} catch { /* unexpected filesystem failure may leave a temporary file */ }
    clearUI(ctx,s);
    states.delete(ctx.sessionManager.getSessionId());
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
    s.perf ??= { promptHits: 0, promptMisses: 0, promptBypasses: 0, contextScans: 0, contextMessages: 0, branchEntries: 0 };
    const rec = reclaimableSummary(s);
    s.perf.peakReclaimableChars = Math.max(s.perf.peakReclaimableChars ?? 0, rec.reclaimableChars);
    const pressure = await contextPressure(ctx);
    if (pressure !== null) s.perf.peakContextPercent = Math.max(s.perf.peakContextPercent ?? 0, Number(pressure.toFixed(1)));
    const totalCalls = Object.values(s.perf.actions ?? {}).reduce((a, b) => a + b, 0);
    if (totalCalls === 0 && shouldAlertPulse(s, pressure, rec, !!s.coldCachePending).triggered) {
      s.perf.missedOpportunities = (s.perf.missedOpportunities ?? 0) + 1;
    }
    updateStatus(ctx,s,modelKey(ctx));
    await updateUiPulse(ctx,s,()=>footer(ctx,s));
  });
  // The tool-result hook runs before the next provider request. It returns passive
  // context, not a queued message. Report the previous completed turn explicitly.
  // Equal text within a batch is deduplicated by the host. No raw output is injected.
  pi.on("tool_result", async (event,ctx) => {
    const s=get(ctx);
    if (!s || s.profile === "off" || event.toolName === TOOL || event.parentToolCallId) return;
    try {
      const count=s.observedTurns;
      if (s.autoTelemetry) {
        // At most once per eight observed completed turns, plus the initial batch.
        // Same-batch identical text lets native delivery deduplicate. No claim that
        // the host discards old footers; cadence bounds new overhead.
        if(s.lastFooter && s.lastFooter.turnCount!==count && count-s.lastFooter.turnCount<(s.uiPrefs?.telemetryInterval??8))return;
        if (!s.lastFooter || s.lastFooter.turnCount!==count) {
          // Store a promise-free snapshot; if parallel hooks race, the first completed
          // snapshot wins and every hook returns the identical text for that batch.
          const coldCache=!!s.coldCachePending;
          const text=await footer(ctx,s,{coldCache});
          if (!s.lastFooter || s.lastFooter.turnCount!==count) {
            s.lastFooter={turnCount:count,text};
            s.telemetryPrepared++;
            if(coldCache)s.coldCachePending=false;
          }
        }
        return {additionalContext:s.lastFooter.text};
      }
      if (!s.uiPrefs?.adaptiveTelemetry) return;
      if (s.lastFooter && s.lastFooter.turnCount===count && s.lastAlertKey) return {additionalContext:s.lastFooter.text};
      const rec=reclaimableSummary(s);
      const pressure=await contextPressure(ctx);
      const alert=shouldAlertPulse(s,pressure,rec,!!s.coldCachePending);
      if(!alert.triggered) return;
      const alertKey=`${alert.reason}:${rec.top.map(r=>r.id).join(",")}:${Math.floor(rec.reclaimableChars/8000)}`;
      if(s.lastAlertKey===alertKey)return;
      const text=await footer(ctx,s,{coldCache:alert.reason==="cold-cache"});
      if (s.lastFooter && s.lastFooter.turnCount===count && s.lastAlertKey) return {additionalContext:s.lastFooter.text};
      s.lastFooter={turnCount:count,text};
      s.lastAlertKey=alertKey;
      s.telemetryPrepared++;
      s.coldCachePending=false;
      return {additionalContext:s.lastFooter.text};
    } catch { return; }
  });
  pi.on("context", (event,ctx) => {
    const s=get(ctx);
    if (!s || s.profile === "off") return;
    s.active=[];
    const positions=new Map<string,number[]>();
    event.messages.forEach((m,i)=>{if(isResult(m)){s.active.push(m);const list=positions.get(m.toolCallId)??[];list.push(i);positions.set(m.toolCallId,list);}});
    s.layout={messageCount:event.messages.length,positions};
    const branch=ctx.sessionManager.getBranch();
    if(s.assistantGrant&&s.assistantGrant!==assistantIdentity(ctx))s.assistantGrant=undefined;
    s.assistantDiagnostics=undefined;
    if(assistantAllowed(s,ctx)){
      s.assistantDiagnostics={historicalSameModelMessages:0,textBlocks:0,protectedOrIneligibleTextBlocks:0,unknownProviderPayloadMessages:0,structurallyEligibleBlocks:0,unpairedOrAmbiguousBlocks:0,unmatchedOrDuplicateBlocks:0,eligibleActiveBlocks:0};
      s.assistantRows=assistantCandidates(event.messages,branch,ctx,s.assistantDiagnostics);
    }else s.assistantRows=undefined;
    s.assistantApplied=0;s.assistantReplay=undefined;
    const assistantPositions=new Map<number,AssistantRow[]>();
    for(const row of s.assistantRows??[]){const list=assistantPositions.get(row.index)??[];list.push(row);assistantPositions.set(row.index,list);}
    const scanned=scanContextBranch(branch,positions,!s.editsPaused);
    s.ambiguousIds=scanned.ambiguous;
    s.editedIds=s.editsPaused?undefined:new Set(scanned.edits.keys());
    const stats=s.perf??={promptHits:0,promptMisses:0,promptBypasses:0,contextScans:0,contextMessages:0,branchEntries:0};
    stats.contextScans++;stats.contextMessages+=event.messages.length;stats.branchEntries+=branch.length;
    // Native notes-backed rollover may be represented only by a changed context.
    // Invalidate an export if any selected row is no longer the same active result.
    if(s.transcript && !s.transcriptBusy) {
      const active=new Map(eligible(s).map(m=>[m.toolCallId,m]));
      const stale=[...s.transcript.rows].some(([id,row])=>{
        const m=active.get(id); return !m||m.toolName!==row.tool||digest(textOf(m))!==row.rawHash;
      });
      if(stale) {try {discardTranscript(s);} catch { /* apply still validates every row */ }}
    }
    if(s.editsPaused)return;
    const edits=scanned.edits;
    if (!edits.size){
      if(ctx.model?.api==="antigravity-acp"&&assistantAllowed(s,ctx))s.assistantReplay={status:"no-assistant-overlays",fullVisibleTextBytes:replayBytes(event.messages),nativeLimitBytes:150000,note:"Approximate visible UTF-8 content, not native replay size."};
      return;
    }
    // First preserve the existing tool overlay. Apply assistant blocks as a
    // second reversible layer, without mutating the input or native history.
    const base=event.messages.map(m=>{
      if (!isResult(m) || ASSISTANT_ID.test(m.toolCallId) || !textOnly(m) || !edits.has(m.toolCallId) || s.ambiguousIds?.has(m.toolCallId)) return m;
      return {...m,content:[{type:"text" as const,text:edits.get(m.toolCallId)!}]};
    });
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
      if(blocked)return {messages:base};
    }
    s.assistantApplied=applied;
    return {messages:transformed};
  });
  pi.on("before_agent_start", async (event,ctx) => {
    const s=get(ctx);
    if (!s) return;
    const currentModel = modelKey(ctx);
    if (s.lastModel && currentModel && s.lastModel !== currentModel) s.coldCachePending = true;
    // A native prompt preparation may retry after setActiveTools changes the base.
    // Mark the applied identity only after success; subsequent preparation is idempotent.
    if(s.assistantGrant&&s.assistantGrant!==assistantIdentity(ctx)){s.assistantGrant=undefined;s.assistantRows=undefined;s.assistantDiagnostics=undefined;s.assistantReplay=undefined;s.assistantApplied=0;}
    if(s.dynamicGrant&&s.dynamicGrant.model!==modelKey(ctx)) {
      try {await revokeDynamic(s);} catch {notifyUI(ctx,"Freehand: native tool selection did not fully restore on model change; check /freehand dynamic status.","warning");}
    }
    if(s.savedScope && s.lastModel!==modelKey(ctx)) {
      await restoreProfile(s,ctx,s.savedScope);
      notifyUI(ctx,`Freehand: model profile applied for ${s.lastModel??"unknown model"}: ${s.profile}.`,"info");
    }
    if (currentModel) s.lastModel = currentModel;
    if (s.profile === "off") {updateStatus(ctx,s,modelKey(ctx));await updateUiPulse(ctx,s,()=>footer(ctx,s));return;}
    const effort=effortStatus(s,ctx);
    const policy = `Freehand is optional. Use help for operations. When a [FH pulse] flags reclaimable tool-result hotspots or right after a model switch (cold cache), use drop (single id or batch ids) or shorten to reclaim context; use recall with an FH result ID for original evidence. Edits are reversible and may affect cache. Unknown usage is not zero. Preserve user/project constraints; delegate when useful.`;
    if (!event.systemPrompt) return;
    const base=Array.isArray(event.systemPrompt)?event.systemPrompt:[event.systemPrompt];
    const {prepared,tactics,report}=prepareCached(s,base,ctx.skills,()=>{
      const prepared=s.skillMode==="catalog" ? prepareCatalog(base,ctx.skills) : {blocks:base,rows:[],status:"full-prompt",diagnostics:undefined};
      const originalChars=base.join("\n").length;
      const tactics=prepareSelectedTactics(prepared.blocks,s.promptMode);
      const preparedChars=tactics.blocks.join("\n").length;
      return {prepared,tactics,report:{mode:s.skillMode,status:prepared.status,skills:prepared.rows.length,originalChars,preparedChars,savedChars:originalChars-preparedChars,diagnostics:prepared.diagnostics,tactics:tactics.report}};
    });
    s.catalog=prepared.rows;s.promptReport=report;
    updateStatus(ctx,s,modelKey(ctx));
    const effortHint=effort.enabled&&effort.allowed.length ? ` Optional: freehand_context action=effort level=<${effort.allowed.join("|")}> adjusts the session reasoning level for subsequent requests; use only if useful.` : "";
    return {systemPrompt:[...tactics.blocks,policy+effortHint]};
  });
  const commandDescription="Freehand v40: menu | preset | configure | settings | doctor | perf | explore | statusbar on/off | telemetry ui | telemetry adaptive | telemetry interval <n> | status | off | context | hybrid | tools | tools native | tools hybrid | tools bash | tools custom <names> | dynamic status | dynamic allow <names> | dynamic off | telemetry auto | telemetry manual | skills full | skills catalog | prompt raw | prompt freehand | prompt minimal | prompt normal | prompt | effort off | effort <ceiling> | memory | memory native | memory lean | profile save | profile save model | profile apply | profile status | profile forget | pulse | discovery | resources | resources tree | compaction | interventions | breakdown | edits status | edits pause | edits resume | assistant status | assistant on | assistant off | reset";
  async function handleCommand(args:string,ctx:any):Promise<unknown> {
      const s=get(ctx);
      if (!s) return notifyUI(ctx,"Freehand is main-agent only or has not initialized.","warning");
      const profileLocation=s.profileLocation??{path:null,source:"not-initialized"};
      const rawArgs=args.trim();
      const cmd=rawArgs.toLowerCase() || "menu";
      if(cmd==="menu")return controlCenter(ctx,(next)=>handleCommand(next,ctx),s);
      if (cmd === "status") return notifyUI(ctx,`Freehand v40: ${s.profile}; prompt=${s.promptMode}; skills=${s.skillMode}; memory=${s.memoryMode}; telemetry=${telemetryMode(s)}; effort=${effortStatus(s,ctx).ceiling??"off"}; observedTurns=${s.observedTurns}; preparedBatches=${s.telemetryPrepared}; edits=${readEdits(ctx.sessionManager.getBranch()).size}; overlay=${s.editsPaused?"paused":"active"}; assistant=${assistantAllowed(s,ctx)?"on":"off"}; transcript=${s.transcript?"open":"none"}; tools=${pi.getActiveTools().join(", ")}`,"info");
      if (typeof ctx?.waitForIdle === "function") await ctx.waitForIdle();
      if(cmd==="doctor")return notifyUI(ctx,JSON.stringify({version:"40.0.0",compatibility:compatibility(pi,ctx),nativeSettings:s.nativeSettings??null,profileLocation,requestedLoadMode:registeredLoadMode,presentation:"not-wire-verified",notes:["Plugin settings snapshot; restart or explicit reload after edits.","Legacy exact-model grants remain scoped; no permissions or native compaction settings changed.","Native Shake public editing API is not integrated.","Provider and child usage can be absent."]},null,2),"info");
      if(cmd==="perf") {
        const totalCalls=Object.values(s.perf?.actions??{}).reduce((a,b)=>a+b,0);
        return notifyUI(ctx,JSON.stringify({counters:s.perf??{},usageSummary:{totalCalls,missedOpportunities:s.perf?.missedOpportunities??0,reclaimableChars:reclaimableSummary(s).reclaimableChars,telemetryMode:telemetryMode(s)},cacheEnabled:s.uiPrefs?.promptCache!==false,cached:!!s.promptCache,scope:"Local projection work only; not model token/time savings. No polling or cached mutable journal."},null,2),"info");
      }
      if(cmd==="settings"||cmd==="settings status"){
        return notifyUI(ctx,JSON.stringify({settings:s.nativeSettings??null,live:{prompt:s.promptMode,tools:s.profile,telemetry:telemetryMode(s),interval:s.uiPrefs?.telemetryInterval??8,pressureThreshold:s.uiPrefs?.pressureThreshold??60,editsPaused:!!s.editsPaused},path:profileLocation.path,note:"Use /settings → Plugins → Freehand (linked package) or omp plugin config list omp-freehand. Restart or /freehand settings reload to apply. Discovery changes require restart. Model-scoped effort grants remain in the legacy profile; native settings do not grant them."},null,2),"info");
      }
      if(cmd==="settings reload"){
        const next=await readNativeSettings(ctx.cwd,options.nativeSettings===true,options.readSettings);
        if(options.nativeSettings&&next.status!=="native")return notifyUI(ctx,"Native plugin settings unavailable; live configuration unchanged.","warning");
        try {const saved=readProfile(profileLocation.path);s.nativeSettings=next;s.editsPaused=false;s.assistantGrant=undefined;await restoreProfile(s,ctx,saved);s.savedScope=saved?.onlyModel?saved:undefined;clearUI(ctx,s);return notifyUI(ctx,`Saved/native preferences applied; requested discovery=${loadMode(next.preferences)} (registered=${registeredLoadMode}; restart if different). Session-only changes replaced.`,"info");}
        catch(e){return notifyUI(ctx,`Reload failed; inspect /freehand status: ${String(e)}`,"warning");}
      }
      if(cmd==="preset"||cmd.startsWith("preset ")){
        const name=cmd==="preset"?await choose(ctx,"Select session preset",Object.keys(PRESETS)):cmd.slice(7);
        if(!name||!Object.prototype.hasOwnProperty.call(PRESETS,name))return notifyUI(ctx,"Presets: native | balanced | autonomous | raw | off. Session only; no new grants.","info");
        if(cmd==="preset"&&!await confirmUI(ctx,"Apply preset",`Apply ${name} to this session? Native tool baseline is restored; no new permissions. Persist separately if desired.`))return;
        const p=PRESETS[name as keyof typeof PRESETS];
        try{discardTranscript(s);await apply(s,p.profile);s.memoryMode=p.memoryMode;s.promptMode=p.promptMode;s.skillMode=p.skillMode;s.autoTelemetry=p.autoTelemetry;s.uiPrefs={...s.uiPrefs??effectiveUi({}),uiTelemetry:false,adaptiveTelemetry:false};s.lastFooter=undefined;s.lastAlertKey=undefined;s.catalog=[];s.promptCache=undefined;s.promptReport=undefined;if(p.profile==="off")s.effortGrant=undefined;return notifyUI(ctx,`Preset ${name} applied for this session. No effort grant created; /freehand effort for current grant.`,"info");}catch(e){return notifyUI(ctx,`Preset failed: ${String(e)}`,"warning");}
      }
      if(cmd==="configure"){
        const category=await choose(ctx,"Freehand session configuration",["Prompt style","Tool profile","Skill exposure","Memory exposure","Telemetry","Effort grant","Context editing","Status indicator"]);
        if(!category)return;
        const choices:Record<string,{prefix:string;values:string[]}>={"Prompt style":{prefix:"prompt",values:["normal","minimal","freehand","raw"]},"Tool profile":{prefix:"tools",values:["native","hybrid","bash"]},"Skill exposure":{prefix:"skills",values:["catalog","full"]},"Memory exposure":{prefix:"memory",values:["native","lean"]},"Telemetry":{prefix:"telemetry",values:["manual","auto","adaptive","ui"]},"Effort grant":{prefix:"effort",values:["off",...effortChoices(ctx)]},"Context editing":{prefix:"edits",values:["pause","resume"]},"Status indicator":{prefix:"statusbar",values:["on","off"]}};
        const row=choices[category],value=await choose(ctx,category,row.values);if(!value)return;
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
        if(s.editsPaused)s.editedIds=undefined;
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
          // Documented registry subpath. Import only on explicit user request;
          // hosts without this API continue running the rest of Freehand.
          const {lookup}=await import("@oh-my-pi/pi-coding-agent/config/registry");
          const scope=(pi as any).pi?.settings;
          if(scope&&typeof lookup==="function") {settings=readInterventionSettings(scope,lookup);registryStatus="read-only";}
        } catch { /* no fallback reads or settings writes */ }
        const counts=s.interventionCounts??{};
        return notifyUI(ctx,JSON.stringify({model:modelKey(ctx),profile:s.profile,registryStatus,settings,
          observedEvents:{ttsrTriggered:counts.ttsr_triggered??0,todoReminder:counts.todo_reminder??0,autoCompactionStart:counts.auto_compaction_start??0,autoRetryStart:counts.auto_retry_start??0},
          scope:"Observed main-session event emissions while Freehand is active, since load or last session/branch transition; across model changes. Not historical counts, actual warning counts, or a cost ledger.",
          nativeControls:{advisor:"/advisor status; /advisor on; /advisor off",subagentAdvisor:"/agents (per-agent advisor)",other:"/settings"},
          note:"Read-only effective settings, not proof of runtime activity. Advisor roster and per-rule overrides may differ; mid-run nudges and hidden capture calls are not fully covered by events. Ratchet is a callable feature, not automatic intervention. Parent overrides may be inherited by children; Freehand writes none and does not suppress events."},null,2),"info");
      }
      if(cmd==="compaction"||cmd==="compaction status") return notifyUI(ctx,JSON.stringify(nativeContextStatus(s,ctx),null,2),"info");
      if(cmd==="discovery"||cmd==="discovery status")return notifyUI(ctx,JSON.stringify({requestedLoadMode:registeredLoadMode,selected:pi.getActiveTools().includes(TOOL),nativeMode:"not-inspected",note:"Startup setting or OMP_FREEHAND_DISCOVERABLE=1/0. Native OMP determines presentation and approval; selection does not prove direct schema exposure. Restart required."},null,2),"info");
      if(cmd==="pulse")return notifyUI(ctx,await footer(ctx,s),"info");
      if(cmd==="resources") return notifyUI(ctx,JSON.stringify(resourceLedger(ctx),null,2),"info");
      if(cmd==="resources tree") return notifyUI(ctx,JSON.stringify(treeResources(ctx),null,2),"info");
      if(cmd==="profile" || cmd==="profile status") {
        try {return notifyUI(ctx,JSON.stringify({path:profileLocation.path,saved:readProfile(profileLocation.path),nativeSettings:s.nativeSettings,note:"Exact model profiles apply at startup and at the next normal user prompt after a model change; unmatched models are off. Up to 16 exact bindings. Global save replaces all bindings. Live changes are not saved automatically. Mid-loop retries are not profile boundaries."},null,2),"info");}
        catch(e) {return notifyUI(ctx,`Profile unavailable: ${String(e)}`,"warning");}
      }
      if(cmd==="profile save" || cmd==="profile save model") {
        try {
          const onlyModel=cmd==="profile save model"?modelKey(ctx):null;
          if(cmd==="profile save model"&&!onlyModel) return notifyUI(ctx,"Current model identity unavailable; profile not saved.","warning");
          effortStatus(s,ctx); // Clear a stale model-specific grant before saving.
          const snapshot:SavedProfile={version:1,profile:s.profile,memoryMode:s.memoryMode,promptMode:s.promptMode,skillMode:s.skillMode,autoTelemetry:s.autoTelemetry,effortGrant:s.profile!=="off"?s.effortGrant??null:null,...(onlyModel?{onlyModel}:{}),...(s.customTools?{customTools:s.customTools}:{})};
          if(onlyModel) {
            const previous=readProfile(profileLocation.path);
            const others=previous?.onlyModel?scopedRows(previous).filter(row=>row.onlyModel!==onlyModel):[];
            if(others.length>=16) throw new Error("Maximum 16 model bindings; use profile save to replace with a global profile or profile forget to clear.");
            if(others.length) snapshot.modelProfiles=others;
          }
          saveProfile(snapshot,profileLocation.path);
          s.savedScope=onlyModel?snapshot:undefined;
          s.lastModel=modelKey(ctx);
          return notifyUI(ctx,`Freehand preferences saved: ${profileLocation.path}. Native settings may override non-authorization fields on restart. UI-only mode/interval are native settings, not legacy profile fields. ${onlyModel?`Exact model binding: ${onlyModel}; unmatched models off.`:"Global profile; previous model bindings replaced."} Any effort permission is exact-model only.`,"info");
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
        try{await apply(s,selection);}catch(e){return notifyUI(ctx,`Cannot change Freehand toolset: ${String(e)}`,"warning");}
        if(selection==="off") s.effortGrant=undefined;
        return notifyUI(ctx,`Freehand: ${selection}. Applies to following requests. /freehand tools for active tool names.`,"info");
      }
      if (cmd === "memory") return notifyUI(ctx,JSON.stringify(memoryStatus(s),null,2),"info");
      if (cmd === "memory native" || cmd === "memory lean") {
        const previous=s.memoryMode;
        s.memoryMode=cmd.endsWith("native")?"native":"lean";
        try { if(s.profile==="hybrid") await apply(s,"hybrid"); }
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
      if (cmd === "telemetry auto" || cmd === "telemetry manual" || cmd==="telemetry ui" || cmd === "telemetry adaptive") {
        const adaptive=cmd==="telemetry adaptive";
        s.autoTelemetry=cmd==="telemetry auto";
        s.uiPrefs={...s.uiPrefs??effectiveUi({}),uiTelemetry:cmd==="telemetry ui",adaptiveTelemetry:adaptive};
        s.lastFooter=undefined;
        s.lastAlertKey=undefined;
        clearUI(ctx,s);
        return notifyUI(ctx,`Freehand telemetry: ${adaptive?"adaptive (model-visible only on flagged pressure or cold cache)":s.uiPrefs.uiTelemetry?"UI-only (no model tokens)":s.autoTelemetry?"auto (passive tool-result context)":"manual (meter)"}.`,"info");
      }
      if (cmd === "breakdown") return notifyUI(ctx,JSON.stringify(await breakdown(ctx),null,2),"info");
      if (cmd === "skills full" || cmd === "skills catalog") {
        s.skillMode=cmd.endsWith("catalog")?"catalog":"full";
        s.catalog=[]; s.promptReport=undefined;
        return notifyUI(ctx,`Freehand skills: ${s.skillMode}. Applies at next user prompt; no skills are hidden globally.`,"info");
      }
      if (cmd === "prompt") return notifyUI(ctx,JSON.stringify(s.promptReport??{mode:s.skillMode,promptMode:s.promptMode,status:"not-prepared-yet"},null,2),"info");
      if (cmd === "prompt raw" || cmd === "prompt freehand" || cmd === "prompt minimal" || cmd === "prompt normal") {
        s.promptMode=cmd.slice(7) as PromptMode;
        s.promptReport=undefined;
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
      notifyUI(ctx,"Usage: /freehand status | off | context | hybrid | tools | tools native | tools hybrid | tools bash | tools custom <names> | dynamic status | dynamic allow <names> | dynamic off | telemetry auto | telemetry manual | telemetry adaptive | skills full | skills catalog | prompt raw | prompt freehand | prompt minimal | prompt normal | prompt | effort off | effort <ceiling> | memory | memory native | memory lean | profile save | profile save model | profile apply | profile status | profile forget | pulse | discovery | resources | resources tree | compaction | interventions | breakdown | edits status | edits pause | edits resume | assistant status | assistant on | assistant off | reset","warning");
  }
  pi.registerCommand("freehand",{description:commandDescription,async handler(args,ctx){
    const s=get(ctx);
    try{await handleCommand(args,ctx);}catch(e){notifyUI(ctx,`Freehand command failed: ${String(e)}`,"warning");}
    finally{if(s){updateStatus(ctx,s,modelKey(ctx));await updateUiPulse(ctx,s,()=>footer(ctx,s));}}
  }});
}
