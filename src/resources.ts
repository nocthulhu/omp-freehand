import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, lstatSync, unlinkSync, rmdirSync, mkdirSync, renameSync, readdirSync, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, isAbsolute, dirname } from "node:path";

import { finite, normalizeUsage } from "./common.ts";
import type { State } from "./common.ts";
import { eligible, textOf } from "./context.ts";

export function usageFrom(branch: readonly any[]) {
  const total = { calls:0, reportedCalls:0, partialCalls:0, unknownCalls:0, input:0, output:0, cacheRead:0, cacheWrite:0, reportedCostUSD:0 };
  const coverage = {input:0,output:0,cacheRead:0,cacheWrite:0,reportedCostUSD:0};
  for (const e of branch) {
    if (e.type !== "message" || e.message?.role !== "assistant") continue;
    total.calls++;
    const {quality,usage} = normalizeUsage(e.message.usage);
    if (quality === "reported") total.reportedCalls++;
    else if (quality === "partial") total.partialCalls++;
    else total.unknownCalls++;
    if (!usage || quality === "zero-or-unreported" || quality === "missing") continue;
    for (const k of ["input","output","cacheRead","cacheWrite","reportedCostUSD"] as const) {
      if (usage[k] !== null) { total[k] += usage[k]!; coverage[k]++; }
    }
  }
  return {...total,
    input:coverage.input?total.input:null, output:coverage.output?total.output:null,
    cacheRead:coverage.cacheRead?total.cacheRead:null, cacheWrite:coverage.cacheWrite?total.cacheWrite:null,
    reportedCostUSD:coverage.reportedCostUSD?total.reportedCostUSD:null, coverage,
    scope:"Sum of available recorded values only. Unknown and missing calls are excluded; not total actual spend."};
}

// Read only OMP's indexed session ledger. This is a different scope from
// usageFrom(branch): never add the two. The host includes completed task
// aggregates in cost; subtract that subset to report own/auxiliary cost.
// The live subagent tree, unreported provider calls and external billing are
// not available from this facade. Do not recursively sum task details.
export function resourceLedger(ctx:any) {
  const unavailable=(reason:string)=>({status:"unavailable",reason,coverage:"unknown",scope:"Native indexed session entries only; not a billing ledger."});
  try {
    if(typeof ctx.sessionManager?.getUsageStatistics!=="function") return unavailable("Host does not expose getUsageStatistics");
    const raw=ctx.sessionManager.getUsageStatistics();
    if(!raw||typeof raw!=="object") return unavailable("No native usage snapshot");
    const recordedCost=finite(raw.cost), taskCost=finite(raw.subagentCost);
    // Permit only negligible floating-point error, never invent a split.
    const tolerance=recordedCost===null?0:Math.max(1e-12,recordedCost*1e-12);
    const split=recordedCost!==null&&taskCost!==null&&taskCost<=recordedCost+tolerance;
    const own=split?Math.max(0,recordedCost!-taskCost!):null;
    const tokens={input:finite(raw.input),output:finite(raw.output),cacheRead:finite(raw.cacheRead),cacheWrite:finite(raw.cacheWrite),total:finite(raw.totalTokens)};
    const orchestration={input:finite(raw.orchestrationInput),output:finite(raw.orchestrationOutput),cacheRead:finite(raw.orchestrationCacheRead)};
    const denominator=tokens.input!==null&&tokens.cacheRead!==null&&tokens.cacheWrite!==null?tokens.input+tokens.cacheRead+tokens.cacheWrite:null;
    const cachedInputShare=denominator!==null&&Number.isFinite(denominator)&&denominator>0?tokens.cacheRead!/denominator:null;
    const status=recordedCost===null||!split||Object.values(tokens).some(v=>v===null)?"partial":Object.values(tokens).every(v=>v===0)&&recordedCost===0?"zero-or-unreported":"recorded";
    return {status,coverage:"incomplete-or-unknown",scope:"All entries indexed by the current session manager (not just active branch); includes assistant/model_usage and persisted task aggregate usage. In-flight or unpersisted subagents and auxiliary work can be absent; inherited entries depend on native fork accounting.",
      recordedUSD:{total:recordedCost,ownAndAuxiliary:own,taskResults:split?taskCost:null},
      recordedTokens:tokens,orchestrationTokens:orchestration,recordedCachedInputShare:cachedInputShare,
      recordedPremiumRequests:finite(raw.premiumRequests),ownAIU:{nano:finite(raw.aiuNano),unknownCalls:finite(raw.aiuUnknownCalls)},
      note:"Native counters, not actual billing or a complete tree total. Zero can mean no recorded usage, missing telemetry or zero catalog cost. Task result cost is already included in total; do not add again. Do not add branch usage, live samples, orchestration tokens or AI credits to these totals. Cache share is cacheRead/(input+cacheRead+cacheWrite), not a provider cache-hit guarantee."};
  } catch {return unavailable("Native usage snapshot failed");}
}
// On-demand alternative ledger: count call records, NEVER copied task aggregates.
// Only link task child journals whose persisted parentToolCallId belongs to a
// task call in the root or an already linked child. No global session scan.
export const TREE_FILE_LIMIT=128, TREE_FILE_BYTES=8*1024*1024, TREE_TOTAL_BYTES=32*1024*1024;
export function treeResources(ctx:any, signal?:AbortSignal, childOffset=0) {
  const unavailable=(reason:string)=>({status:"unavailable",coverage:"unknown",reason,note:"Separate call-record view; do not add to resources or usage."});
  try {
    if(ctx.agent?.kind!=="main")return unavailable("Main agent only");
    const sm=ctx.sessionManager;
    const rootFile=sm?.getSessionFile?.(), rootHeader=sm?.getHeader?.(), rootEntries=sm?.getEntries?.();
    if(typeof rootFile!=="string"||!isAbsolute(rootFile)||!rootFile.endsWith(".jsonl")||rootHeader?.type!=="session"||typeof rootHeader.id!=="string"||rootHeader.id!==sm.getSessionId()||!Array.isArray(rootEntries))return unavailable("Persisted root session and indexed entries required");
    if(signal?.aborted)return unavailable("Cancelled");
    const rootDir=rootFile.slice(0,-6);
    const stats={filesExamined:0,bytesRead:0,linkedSessions:0,unlinkedJournals:0,skippedFiles:0,duplicateSessions:0,invalidRecords:0,limitsReached:false,titleSlots:0,taskForkHeaders:0,rejectedHeader:0,rejectedTitleSlot:0,rejectedFork:0,missingParentLink:0,conflictingParentLink:0,unmatchedParentLink:0};
    const sum=()=>({calls:0,reportedCalls:0,partialCalls:0,unknownCalls:0,known:{input:0,output:0,cacheRead:0,cacheWrite:0,reportedCostUSD:0},fields:{input:0,output:0,cacheRead:0,cacheWrite:0,reportedCostUSD:0}});
    type Sum=ReturnType<typeof sum>;
    const own=sum(),children=sum(), taskIds=new Set<string>(),linkedTaskIds=new Set<string>(), sessions=new Set<string>([rootHeader.id]);
    const taskOwners=new Map<string,Set<string>>();
    const childRecords:{sessionId:string;parentTaskCallId:string;parentSessionId:string|null;usage:Sum}[]=[];
    function recordTask(id:string,owner:string){taskIds.add(id);const owners=taskOwners.get(id)??new Set<string>();owners.add(owner);taskOwners.set(id,owners);}
    const fields=["input","output","cacheRead","cacheWrite","reportedCostUSD"] as const;
    const afterInherited=(header:any,entries:any[])=>{
      if(header.inheritedThroughEntryId===undefined)return entries;
      if(typeof header.inheritedThroughEntryId!=="string")return null;
      const at=entries.findIndex(e=>e?.id===header.inheritedThroughEntryId);
      return at<0?null:entries.slice(at+1);
    };
    function accumulate(entries:any[],target:Sum,owner:string) {
      const seen=new Set<string>();
      for(const e of entries) {
        if(!e||typeof e.id!=="string") {if(e?.type==="model_usage"||e?.type==="message"&&e.message?.role==="assistant")stats.invalidRecords++;continue;}
        if(seen.has(e.id)){stats.invalidRecords++;continue;}seen.add(e.id);
        const m=e.type==="message"?e.message:undefined;
        if(m?.role==="assistant"&&Array.isArray(m.content))for(const c of m.content)if(c?.type==="toolCall"&&c.name==="task"&&typeof c.id==="string")recordTask(c.id,owner);
        if(m?.role==="toolResult"&&m.toolName==="task"&&typeof m.toolCallId==="string")recordTask(m.toolCallId,owner);
        if(e.type!=="model_usage"&&m?.role!=="assistant")continue;
        target.calls++;
        const {quality,usage}=normalizeUsage(e.type==="model_usage"?e.usage:m.usage);
        if(quality==="reported")target.reportedCalls++;else if(quality==="partial")target.partialCalls++;else target.unknownCalls++;
        if(!usage||quality==="missing"||quality==="zero-or-unreported")continue;
        for(const k of fields)if(usage[k]!==null){target.known[k]+=usage[k]!;target.fields[k]++;}
      }
    }
    const rootRows=afterInherited(rootHeader,rootEntries);
    if(!rootRows)return unavailable("Inherited root boundary unavailable");
    accumulate(rootRows,own,rootHeader.id);
    type Candidate={file:string,header:any,init:any,rows:any[]};
    let pending:Candidate[]=[];
    const visited=new Set<string>();
    const directories:string[]=[rootDir];
    while(directories.length||pending.length){
      if(signal?.aborted)return unavailable("Cancelled");
      while(directories.length){
        const dir=directories.shift()!;
        if(visited.has(dir))continue;visited.add(dir);
        try{
          const ds=lstatSync(dir);if(!ds.isDirectory()||ds.isSymbolicLink()){stats.skippedFiles++;continue;}
          // Do not traverse arbitrary artifact directories, only a linked journal's stem.
          const entries=readdirSync(dir,{withFileTypes:true});
          for(const item of entries){
            if(!item.name.endsWith(".jsonl"))continue;
            if(stats.filesExamined>=TREE_FILE_LIMIT||stats.bytesRead>=TREE_TOTAL_BYTES){stats.limitsReached=true;break;}
            stats.filesExamined++;
            if(!item.isFile()||item.isSymbolicLink()){stats.skippedFiles++;continue;}
            const file=join(dir,item.name);
            try{
              const st=lstatSync(file);
              if(!st.isFile()||st.isSymbolicLink()||st.size>TREE_FILE_BYTES||stats.bytesRead+st.size>TREE_TOTAL_BYTES){stats.skippedFiles++;if(st.size>TREE_FILE_BYTES||stats.bytesRead+st.size>TREE_TOTAL_BYTES)stats.limitsReached=true;continue;}
              // Read at most the observed size; no follow-up reads of a growing file.
              const fd=openSync(file,"r");let bytes=0;const buf=Buffer.alloc(st.size);
              try{const actual=fstatSync(fd);if(!actual.isFile()||actual.size!==st.size||actual.ino!==st.ino||actual.dev!==st.dev){stats.skippedFiles++;continue;}
                while(bytes<buf.length){const n=readSync(fd,buf,bytes,buf.length-bytes,null);if(!n)break;bytes+=n;}
              }finally{closeSync(fd);}
              stats.bytesRead+=bytes;
              if(bytes!==st.size){stats.skippedFiles++;continue;}
              const lines=buf.toString("utf8",0,bytes).split(/\r?\n/).filter(l=>l.trim());
              const rows:any[]=[];let bad=false;
              for(const line of lines){try{const parsed=JSON.parse(line);if(!parsed||typeof parsed!=="object"||Array.isArray(parsed))throw new Error("non-object record");rows.push(parsed);}catch{bad=true;break;}}
              if(bad){stats.skippedFiles++;continue;}
              // OMP v19.4.9 stores an optional physical title slot BEFORE the
              // logical session header. Validate its shape like the native loader.
              if(rows[0]?.type==="title"){
                const t=rows.shift();
                if(t.v!==1||typeof t.title!=="string"||typeof t.updatedAt!=="string"||typeof t.pad!=="string"||(t.source!==undefined&&t.source!=="auto"&&t.source!=="user")){stats.rejectedTitleSlot++;stats.unlinkedJournals++;continue;}
                stats.titleSlots++;
              }
              const header=rows.shift();
              if(header?.type!=="session"||typeof header.id!=="string"||!header.id){stats.rejectedHeader++;stats.unlinkedJournals++;continue;}
              // Fresh native task sessions explicitly carry forkTrigger="task".
              // They are not conversation-copy forks. Continue excluding all
              // other fork/continuation kinds; legacy unmarked files still
              // require an exact recorded parent task call ID.
              if(header.continuationOf!==undefined||(header.forkTrigger!==undefined&&header.forkTrigger!=="task")){stats.rejectedFork++;stats.unlinkedJournals++;continue;}
              if(header.forkTrigger==="task")stats.taskForkHeaders++;
              const inits=rows.filter(e=>e?.type==="session_init"&&typeof e.parentToolCallId==="string"&&e.parentToolCallId.length>0);
              const linkIds=new Set(inits.map(e=>e.parentToolCallId));
              if(linkIds.size>1){stats.conflictingParentLink++;stats.unlinkedJournals++;continue;}
              const init=inits.find(e=>typeof e.agent==="string"&&e.agent.length>0);
              if(!init){stats.missingParentLink++;stats.unlinkedJournals++;continue;}
              const eligibleRows=afterInherited(header,rows);
              if(!eligibleRows){stats.skippedFiles++;continue;}
              // Only a numeric usage projection and task IDs are eventually returned.
              pending.push({file,header,init,rows:eligibleRows});
            }catch{stats.skippedFiles++;}
          }
        }catch(e:any){if(e?.code!=="ENOENT")stats.skippedFiles++;}
      }
      let linked=false;const remaining:Candidate[]=[];
      for(const child of pending){
        if(!taskIds.has(child.init.parentToolCallId)){remaining.push(child);continue;}
        if(sessions.has(child.header.id)){stats.duplicateSessions++;continue;}
        sessions.add(child.header.id);linkedTaskIds.add(child.init.parentToolCallId);stats.linkedSessions++;linked=true;
        const childUsage=sum();
        const parentOwners=taskOwners.get(child.init.parentToolCallId);
        const parentSessionId=parentOwners?.size===1?[...parentOwners][0]:null;
        accumulate(child.rows,childUsage,child.header.id);
        for(const k of fields){children.known[k]+=childUsage.known[k];children.fields[k]+=childUsage.fields[k];}
        for(const k of ["calls","reportedCalls","partialCalls","unknownCalls"] as const)children[k]+=childUsage[k];
        childRecords.push({sessionId:child.header.id,parentTaskCallId:child.init.parentToolCallId,parentSessionId,usage:childUsage});
        directories.push(child.file.slice(0,-6));
      }
      pending=remaining;
      if(!linked){stats.unlinkedJournals+=pending.length;stats.unmatchedParentLink+=pending.length;break;}
    }
    function project(a:Sum){return {calls:a.calls,reportedCalls:a.reportedCalls,partialCalls:a.partialCalls,unknownCalls:a.unknownCalls,
      reportedCostUSD:a.fields.reportedCostUSD?a.known.reportedCostUSD:null,
      recordedTokens:{input:a.fields.input?a.known.input:null,output:a.fields.output?a.known.output:null,cacheRead:a.fields.cacheRead?a.known.cacheRead:null,cacheWrite:a.fields.cacheWrite?a.known.cacheWrite:null},fieldCoverage:a.fields};}
    const combined=sum();for(const k of fields){combined.known[k]=own.known[k]+children.known[k];combined.fields[k]=own.fields[k]+children.fields[k];}
    for(const k of ["calls","reportedCalls","partialCalls","unknownCalls"] as const)combined[k]=own[k]+children[k];
    return {status:stats.linkedSessions?"recorded-partial":taskIds.size?"no-linked-child-journals":"no-recorded-task-calls",coverage:"incomplete-or-unknown",scope:"Own assistant/model_usage call records in root indexed entries plus linked task child journals. All task tool-result aggregates excluded, including synchronous ones.",
      ownAndAuxiliary:project(own),linkedTaskChildren:project(children),combined:project(combined),
      children:childRecords.slice(childOffset,childOffset+16).map(c=>({sessionId:c.sessionId,parentTaskCallId:c.parentTaskCallId,parentSessionId:taskOwners.get(c.parentTaskCallId)?.size===1?c.parentSessionId:null,usage:project(c.usage)})),
      childOffset,childTotal:childRecords.length,nextChildOffset:childOffset+16<childRecords.length?childOffset+16:null,
      diagnostics:{...stats,taskCallIds:taskIds.size,linkedTaskCallIds:linkedTaskIds.size,unmatchedTaskCallIds:taskIds.size-linkedTaskIds.size,ambiguousParentTaskIds:[...taskOwners.values()].filter(x=>x.size>1).length},
      note:"Independent alternative to native resources and branch usage; NEVER add them. Missing/zero-filled usage, unlinked or unpersisted children, eval, advisor journals, forks, evicted files and in-flight calls may be absent. Not actual billing. Files read only on explicit meter or resources tree."};
  }catch{return unavailable("Journal accounting failed");}
}

// V32: inexpensive, cumulative native session snapshot; no journal traversal.
// A zero native ledger is not proof of free inference. No wire/cache guarantees.

export type ReclaimableSummary = { eligibleCount: number; reclaimableChars: number; top: { id: string; tool: string; chars: number }[] };

export function reclaimableSummary(s:State,edits?:Map<string,string>):ReclaimableSummary {
  const rec:ReclaimableSummary={eligibleCount:0,reclaimableChars:0,top:[]};
  if(s.editsPaused)return rec;
  for(const m of eligible(s)) {
    if(edits?edits.has(m.toolCallId):s.editedIds?.has(m.toolCallId))continue;
    const visible=textOf(m).length;
    if(visible<=120)continue;
    rec.eligibleCount++;
    rec.reclaimableChars+=visible;
    rec.top.push({id:m.toolCallId,tool:m.toolName,chars:visible});
  }
  rec.top=rec.top.sort((a,b)=>b.chars-a.chars).slice(0,4);
  return rec;
}

export function shouldAlertPulse(s:State,pressure:number|null,rec:ReclaimableSummary,coldCache=false):{triggered:boolean;reason:"pressure"|"cold-cache"|"bloat"|null} {
  const threshold=s.uiPrefs?.pressureThreshold??60;
  if(rec.eligibleCount===0||rec.reclaimableChars<2000)return {triggered:false,reason:null};
  if(threshold>0&&pressure!==null&&pressure>=threshold)return {triggered:true,reason:"pressure"};
  if(coldCache&&rec.reclaimableChars>=8000)return {triggered:true,reason:"cold-cache"};
  if(rec.reclaimableChars>=32000)return {triggered:true,reason:"bloat"};
  return {triggered:false,reason:null};
}
export async function footer(ctx:any,s:State,opts?:{coldCache?:boolean;edits?:Map<string,string>}) {
  let context:any;
  try { context=await ctx.getContextUsage(); } catch { /* unavailable */ }
  const tokens=finite(context?.tokens), window=finite(context?.contextWindow);
  const ledger=resourceLedger(ctx);
  const recorded="recordedUSD" in ledger?ledger.recordedUSD?.total:null;
  const cache="recordedCachedInputShare" in ledger?ledger.recordedCachedInputShare:null;
  const cost=typeof recorded==="number"&&recorded>0?`$${recorded.toFixed(4)}`:"?";
  const share=typeof cache==="number"&&Number.isFinite(cache)?`${(100*cache).toFixed(1)}%`:"?";
  const elapsed=Math.max(0,Math.floor((Date.now()-s.started)/1000));
  const base=`[FH pulse] ctx~${tokens??"?"}/${window??"?"} | recorded session cost~${cost} | cache~${share} | load elapsed=${elapsed}s | observed turns=${s.observedTurns}.`;
  const reportedPct=finite(context?.percent);
  const pressure=reportedPct!==null?reportedPct:tokens!==null&&window!==null&&window>0?(tokens/window)*100:null;
  const rec=reclaimableSummary(s,opts?.edits);
  const alert=shouldAlertPulse(s,pressure,rec,opts?.coldCache);
  if(!alert.triggered)return `${base} Estimates/partial ledger; no action needed.`;
  const topList=rec.top.map(r=>`${r.id}(${r.tool}:${r.chars})`).join(", ");
  return `${base} Reclaimable≈${rec.reclaimableChars} chars across ${rec.eligibleCount} result(s)${alert.reason==="cold-cache"?" (cold cache after model switch)":alert.reason==="pressure"&&pressure!==null?` (pressure ${pressure.toFixed(1)}%)`:""}. Review: freehand_context(action="inspect"). If results are stale, use action="drop" with exact ids[]; shorten useful evidence instead. Keep what you still need. Candidates: [${topList}].`;
}

// One neutral, model-facing resource line. Values only: no advice or candidates.
function compactCount(value:number|null):string {
  if(value===null||!Number.isFinite(value))return "?";
  const abs=Math.abs(value);
  if(abs<999.5)return String(Math.round(value));
  if(abs<999_500)return `${fixed(value/1_000,1)}k`;
  return `${fixed(value/1_000_000,1)}M`;
}
function fixed(value:number,digits:number):string {
  return value.toFixed(digits).replace(/\.0+$/,"").replace(/(\.\d*?)0+$/,"$1").replace(/\.$/,"");
}
function elapsedText(started:unknown):string {
  if(typeof started!=="number"||!Number.isFinite(started))return "?";
  const seconds=Math.max(0,Math.floor((Date.now()-started)/1_000));
  if(seconds<60)return `${seconds}s`;
  if(seconds<3_600)return `${Math.floor(seconds/60)}m${seconds%60}s`;
  return `${Math.floor(seconds/3_600)}h${Math.floor((seconds%3_600)/60)}m`;
}
type MeterContext = { sessionManager?: { getHeader?: () => { timestamp?: unknown } | null } };
// Prefer the native session header timestamp (persists across resume) over the
// plugin's in-memory load time; fall back to it only when the host omits one.
function sessionStarted(ctx: MeterContext | null | undefined, s: State): unknown {
  try {
    const raw = ctx?.sessionManager?.getHeader?.()?.timestamp;
    const parsed = typeof raw === "string" ? Date.parse(raw) : typeof raw === "number" ? raw : Number.NaN;
    if (Number.isFinite(parsed)) return parsed;
  } catch { /* fall back to the in-memory start */ }
  return s?.started;
}
function commaCount(value:number):string {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g,",");
}
// The latest provider request's input size: the newest assistant usage in the
// active branch. Missing, zero-filled, or partial usage is unknown, not zero.
function latestAssistantInput(ctx:any):number|null {
  try {
    const branch=ctx?.sessionManager?.getBranch?.();
    if(!Array.isArray(branch))return null;
    for(let i=branch.length-1;i>=0;i--){
      const entry=branch[i];
      if(entry?.type!=="message"||entry?.message?.role!=="assistant")continue;
      const {quality,usage}=normalizeUsage(entry.message.usage);
      if(!usage||quality==="missing"||quality==="zero-or-unreported")return null;
      if(usage.input===null||usage.cacheRead===null||usage.cacheWrite===null)return null;
      return usage.input+usage.cacheRead+usage.cacheWrite;
    }
  } catch { /* unavailable */ }
  return null;
}
// FreeHand's status_line, with the meter's existing known/unknown handling.
function freehandMeterLine(ctx:any,s:State,context:any,opts:{turn?:number;transcriptStatus?:string|null}|undefined,status:string):string {
  const tokens=latestAssistantInput(ctx)??finite(context?.tokens),window=finite(context?.contextWindow);
  const ledger=resourceLedger(ctx);
  const recorded="recordedTokens" in ledger?ledger.recordedTokens:null;
  let input=finite(recorded?.input),cacheRead=finite(recorded?.cacheRead),cacheWrite=finite(recorded?.cacheWrite),out=finite(recorded?.output);
  let cost="recordedUSD" in ledger?finite(ledger.recordedUSD?.total):null;
  // Some providers report usage only on a run's final message, so mid-run totals
  // read as all zeros. Zero recorded tokens after a completed request is unknown, not zero.
  if((input??0)+(cacheRead??0)+(cacheWrite??0)+(out??0)===0){input=cacheRead=cacheWrite=out=null;if(!cost)cost=null;}
  const totalIn=input!==null&&cacheRead!==null&&cacheWrite!==null?input+cacheRead+cacheWrite:null;
  const observed=finite(s?.observedTurns);
  const turn=finite(opts?.turn)??observed;
  const started=sessionStarted(ctx,s);
  const elapsed=typeof started==="number"&&Number.isFinite(started)?Math.max(0,Date.now()-started)/60_000:null;
  const line=`[harness] turn ${turn===null?"?":Math.floor(turn)} | context ${tokens===null?"?":commaCount(tokens)}${window===null?"":` / ${commaCount(window)}`} tokens | total in ${totalIn===null?"?":commaCount(totalIn)} (cached ${cacheRead===null?"?":commaCount(cacheRead)}) out ${out===null?"?":commaCount(out)}${cost===null?"":` | $${cost.toFixed(2)}`} | ${elapsed===null?"?":elapsed.toFixed(1)} min elapsed`;
  return status?`${line} | ${status}`:line;
}
export async function meterLine(ctx:any,s:State,opts?:{turn?:number;transcriptStatus?:string|null}):Promise<string> {
  let context:any;
  try { context=await ctx?.getContextUsage?.(); } catch { /* unavailable */ }
  const status=typeof opts?.transcriptStatus==="string"?opts.transcriptStatus.replace(/\s+/g," ").trim():"";
  if(s?.meterStyle==="freehand")return freehandMeterLine(ctx,s,context,opts,status);
  const tokens=finite(context?.tokens), window=finite(context?.contextWindow);
  const reported=finite(context?.percent);
  const pressure=reported!==null?reported:tokens!==null&&window!==null&&window>0?(tokens/window)*100:null;
  const ledger=resourceLedger(ctx);
  const recorded="recordedUSD" in ledger?finite(ledger.recordedUSD?.total):null;
  const total="recordedTokens" in ledger?finite(ledger.recordedTokens?.total):null;
  const cache="recordedCachedInputShare" in ledger?finite(ledger.recordedCachedInputShare):null;
  const cost=recorded===null?"?":`$${recorded.toFixed(2)}`;
  const cached=cache===null?"?":`${fixed(cache*100,1)}%`;
  const observed=finite(s?.observedTurns);
  const turn=finite(opts?.turn)??observed;
  const line=`[meter] turn ${turn===null?"?":Math.floor(turn)} | ctx ${compactCount(tokens)}/${compactCount(window)} (${pressure===null?"?":`${fixed(pressure,1)}%`}) | tok ${compactCount(total)} cached ${cached} | ${cost} | ${elapsedText(sessionStarted(ctx,s))}`;
  return status?`${line} | ${status}`:line;
}

