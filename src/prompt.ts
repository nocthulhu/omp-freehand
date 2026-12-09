import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, lstatSync, unlinkSync, rmdirSync, mkdirSync, renameSync, readdirSync, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, isAbsolute, dirname } from "node:path";

import { TOOL } from "./common.ts";
import type { SkillRow, PromptMode, TacticsReport } from "./common.ts";

// Transform only registry-verified skill description rows. Preserve all other
// lines, including native skill-use instructions and project/always-apply rules.
// Accept the dedicated XML listing seen at runtime and the native Markdown template.
export function prepareCatalog(base:string[], hostSkills:unknown) {
  type Hit = {index:number; row:SkillRow; prefix:string};
  const diagnostics={registrySize:0, xmlOpen:0, xmlClose:0, markdownAnchors:0, matchedRows:0, format:"unknown"};
  const unchanged = (status:string, rows:SkillRow[] = []) => ({blocks:base,rows,status,diagnostics});
  if (!Array.isArray(hostSkills)) return unchanged("host-skill-registry-unavailable");
  const norm=(v:string)=>v.trim().replace(/\s+/g," ");
  const known=new Map<string,string>();
  for(const value of hostSkills) {
    if (!value || typeof value.name!=="string" || typeof value.description!=="string") continue;
    if (!/^[A-Za-z0-9_.-]+$/.test(value.name)) continue;
    if (known.has(value.name) && known.get(value.name)!==norm(value.description)) return unchanged("ambiguous-registry-entry");
    known.set(value.name,norm(value.description));
  }
  diagnostics.registrySize=known.size;
  if(!known.size) return unchanged("empty-skill-registry");
  const parts=base.map(block=>block.split(/(\r?\n)/));
  const positions=(pattern:RegExp)=>parts.flatMap((lines,i)=>lines.flatMap((line,j)=>j%2===0&&pattern.test(line.trim())?[{i,j}]:[]));
  const opens=positions(/^<skills>$/), closes=positions(/^<\/skills>$/);
  const anchors=positions(/^Matching skill\s*→\s*MUST read skill:\/\/ first\.$/);
  diagnostics.xmlOpen=opens.length; diagnostics.xmlClose=closes.length; diagnostics.markdownAnchors=anchors.length;
  let i:number,start:number,end:number,xml=false;
  if(opens.length||closes.length) {
    if(opens.length!==1 || closes.length!==1 || opens[0].i!==closes[0].i || opens[0].j>=closes[0].j) return unchanged("ambiguous-xml-skill-block");
    i=opens[0].i; start=opens[0].j+2; end=closes[0].j; xml=true; diagnostics.format="xml";
    // Refuse a skills block embedded in project instructions or another explicit
    // project-rule block rather than altering a quoted example in such content.
    const prefix=parts[i].slice(0,opens[0].j).join("");
    for(const tag of ["repo-rules","project-rules","user-instructions","system-reminder"]) {
      if(prefix.lastIndexOf(`<${tag}>`)>prefix.lastIndexOf(`</${tag}>`)) return unchanged("skills-block-inside-protected-section");
    }
  } else {
    if(anchors.length!==1) return unchanged("native-skill-anchor-not-unique");
    i=anchors[0].i; start=anchors[0].j+2; end=parts[i].length; diagnostics.format="markdown";
    if(!parts[i].slice(0,start).some(line=>line.trim()==="# Skills & Rules")) return unchanged("native-section-not-found");
  }
  const lines=parts[i], hits:Hit[]=[], seen=new Set<string>();
  for(let j=start;j<end;j+=2) {
    const line=lines[j];
    if(!line.trim()) continue;
    const m=/^(\s*(?:[-*]\s+)?)([A-Za-z0-9_.-]+):\s*(.+?)\s*$/.exec(line);
    if(!m || !known.has(m[2]) || known.get(m[2])!==norm(m[3])) {
      // Markdown rows must form the first contiguous run after the anchor.
      // In XML leave unrelated lines intact; never remove a non-matching line.
      if(!xml) break;
      continue;
    }
    if(seen.has(m[2])) return unchanged("duplicate-skill-row");
    seen.add(m[2]); hits.push({index:j,row:{name:m[2],description:m[3]},prefix:m[1]});
  }
  diagnostics.matchedRows=hits.length;
  if(!hits.length) return unchanged("no-verifiable-skill-rows");
  const rows=hits.map(h=>h.row);
  // Replace only verified single lines, not the entire enclosing block. Unknown
  // descriptions, headings and native instructions are retained byte-for-byte.
  const out=lines.slice();
  for(const hit of hits) out[hit.index]=`${hit.prefix}${hit.row.name}`;
  const first=hits[0].index;
  const newline=lines[first+1]||"\n";
  out[first]=`Skill catalog: search the verified descriptions with ${TOOL} action=skills and query=<keywords>. Read applicable skill:// entries before proceeding; native skill rules still apply.${newline}${out[first]}`;
  const prepared=out.join("");
  if(prepared.length>=base[i].length) return unchanged("catalog-not-smaller",rows);
  const blocks=base.slice(); blocks[i]=prepared;
  return {blocks,rows,status:"prepared",diagnostics};
}


// A native template is an explicit launch-time choice, not an extension profile.
// Only recognize our exact rendered header at the start of block zero.
export function prepareSelectedTactics(base:string[], mode:PromptMode):{blocks:string[];report:TacticsReport} {
  const nativeHeader="You are a coding agent working in OMP.\nFreehand native-minimal template v30.";
  const prefix=base[0]?.replace(/\r\n/g,"\n")??"";
  if(prefix===nativeHeader||prefix.startsWith(nativeHeader+"\n")) {
    return {blocks:base,report:{mode:"native-minimal",status:"native-template-rendered",sections:[],savedChars:0}};
  }
  return mode==="freehand"||mode==="raw" ? prepareFreehand(base,mode) : prepareTactics(base,mode);
}

// Optional, deliberately selective prompt simplification. Only the exact native
// General section of OMP 19.4.x is replaced; never replace whole system blocks.
// Keep tool I/O, permissions, verification, delegation gates, and project rules.
export function prepareTactics(base:string[], mode:PromptMode):{blocks:string[];report:TacticsReport} {
  const unchanged=(status:string)=>({blocks:base,report:{mode,status,sections:[],savedChars:0}});
  if(mode==="normal") return unchanged("native");
  const parts=base.map(b=>b.split(/(\r?\n)/));
  const positions=(line:string)=>parts.flatMap((p,i)=>p.flatMap((v,j)=>j%2===0&&v.trim()===line?[{i,j}]:[]));
  const policy=positions("⁂ Tool Policy"), general=positions("# General"), io=positions("# Tool I/O");
  if(policy.length!==1||general.length!==1||io.length!==1) return unchanged("native-tactics-anchor-not-unique");
  const a=policy[0], g=general[0], b=io[0];
  if(a.i!==g.i||g.i!==b.i||!(a.j<g.j&&g.j<b.j)) return unchanged("native-tactics-boundary-mismatch");
  const lines=parts[a.i];
  // Do not treat a template example in a project or skill as native guidance.
  const prior=base.slice(0,a.i).join("\n")+"\n"+lines.slice(0,a.j).join("");
  if(!/^You are omp's trusted coding assistant\./m.test(prior)||!/^⁂ Runtime\s*$/m.test(prior)) return unchanged("native-prompt-signature-missing");
  for(const tag of ["project-context","repo-rules","project-rules","generic-rules","domain-rules","skills","user-instructions","system-reminder"]){
    if(prior.lastIndexOf(`<${tag}>`)>prior.lastIndexOf(`</${tag}>`)) return unchanged("protected-section");
  }
  if(/<project-context(?:\s|>)/.test(prior)) return unchanged("after-project-footer");
  if(lines.slice(a.j+2,g.j).some((v,j)=>j%2===0&&v.trim())) return unchanged("unexpected-policy-header-content");
  const body=lines.slice(g.j+2,b.j).filter((v,j)=>j%2===0).map(v=>v.trim()).filter(Boolean);
  const known=[
    "Every turn costs seconds: batch independent reads, searches, and edits into the fewest turns. SHOULD resolve prerequisites, parallelize independent calls. Retry empty/partial/narrow results differently.",
    "- **Direct entry.** Request names a file? Read it on turn 1. Names a symbol or command? Search for it, or run only that command. NEVER spend a turn on exploratory `ls`, `find`, `cat`, or `git log`.",
    "- **Single-pass edits.** Batch every known edit, including existing tests asserting a value or symbol you changed, into one call. NEVER confirm an edit by re-reading or grepping."
  ];
  if(body.length!==known.length||body.some((v,i)=>v!==known[i])) return unchanged("native-tactics-text-mismatch");
  const newline=lines[g.j+1]||"\n";
  const text="Choose an efficient investigation and editing strategy for the task. Resolve prerequisites, use independent calls together when useful, and adjust your approach to evidence. Follow the tool, project and verification rules below.";
  const original=lines.slice(g.j+2,b.j).join("");
  const replacement=text+newline+newline;
  if(replacement.length>=original.length) return unchanged("not-smaller");
  const blocks=base.slice();
  blocks[a.i]=lines.slice(0,g.j+2).join("")+replacement+lines.slice(b.j).join("");
  return {blocks,report:{mode,status:"prepared",sections:["Tool Policy / General"],savedChars:original.length-replacement.length}};
}


// Stronger, opt-in strategy reduction. Not a raw system-prompt replacement:
// native runtime metadata, custom instructions, approval and project blocks stay.
// Only recognized stock tactics in a uniquely anchored native policy block are
// replaced. Unknown lines are kept. Never rewrite rules embedded in XML/footer.
export function prepareFreehandCore(base:string[], mode:"freehand"|"raw"="freehand"):{blocks:string[];report:TacticsReport} {
  const unchanged=(status:string)=>({blocks:base,report:{mode,status,sections:[],savedChars:0}});
  const minimal=prepareTactics(base,"minimal");
  if(minimal.report.status!=="prepared") return unchanged(minimal.report.status);
  const fallback=(status:string)=>({blocks:minimal.blocks,report:{mode,status,sections:minimal.report.sections,savedChars:minimal.report.savedChars}});
  const blocks=minimal.blocks.slice();
  const loc=(pattern:RegExp)=>blocks.flatMap((b,i)=>b.split(/\r?\n/).flatMap((line,j)=>pattern.test(line.trim())?[{i,j}]:[]));
  const policy=loc(/^⁂ Tool Policy$/), role=loc(/^You are omp's trusted coding assistant\.$/), runtime=loc(/^⁂ Runtime$/);
  const workflow=loc(/^⁂ Workflow$/), delivery=loc(/^⁂ Delivery$/), critical=loc(/^⁂ Critical$/);
  if([policy,role,runtime,workflow,delivery,critical].some(a=>a.length!==1)) return fallback("partial-minimal-boundaries-not-unique");
  const i=policy[0].i;
  if(![role,runtime,workflow,delivery,critical].every(a=>a[0].i===i)||!(role[0].j<runtime[0].j&&runtime[0].j<policy[0].j&&policy[0].j<workflow[0].j&&workflow[0].j<delivery[0].j&&delivery[0].j<critical[0].j)) return fallback("partial-minimal-boundary-mismatch");
  const lines=blocks[i].split(/(\r?\n)/);
  const normal=(v:string)=>v.trim().replace(/^[-*]\s+/,"").replace(/\*\*/g,"");
  // Exact or tightly bounded stock-line signatures. Keep unknown lines, including
  // extension-added policy; do not strip a whole section by heading alone.
  const rules:Record<string,{match:RegExp;replacement?:string}[]>={
    "Specialized Tools":[
      {match:/^Language server available: MUST use `[^`]+` for definitions, type definitions, implementations, references, hover; code actions for refactors\/imports\/fixes\. NEVER text-search\/edit for code intelligence\.$/,replacement:"Use language-server intelligence or other suitable tools when useful."},
      {match:/^Unknown behavior\/location: descriptive `[^`]+` FIRST; NEVER guess `grep`\/`glob` targets\.$/},
      {match:/^NEVER use python via `[^`]+` to issue individual edits; MUST use `[^`]+`\.$/}
    ],
    "Exploration":[
      {match:/^NEVER open guessed files\.(?: Read `[^`]+` hits only\.)?(?: Read small files whole; ranges only for large files\. NEVER re-read content you already have\.)?$/,replacement:"Choose an evidence-driven exploration strategy."},
      // The stock path-resolution/scan-scope restriction is intentionally retained.
    ],
    "Delegation":[
      // Explicit user-request gates and other authorization text are never matched.
      {match:/^Delegation (?:is )?default\.$/},
      {match:/^Delegation preferred\.$/},
      {match:/^(?:Delegation (?:is )?default\. )?Once design settles, MUST fan work to `[^`]+`, except ONLY: approximately-under-30-line single-file edit; direct answer\/explanation without code changes; or user explicitly asks you to run a command\. All other multi-file changes, refactors, features, tests, investigations MUST decompose\/delegate\.$/,replacement:"Delegate when it improves the task, within existing delegation permissions."},
      {match:/^(?:Delegation preferred\. )?Once design settles, SHOULD fan substantial work to `[^`]+`; multi-file changes, refactors, features, tests, investigations strong candidates\.(?: Judge small single-file\/interactive work\.)?$/,replacement:"Delegate when useful and authorized."},
      {match:/^Judge small single-file\/interactive work\.$/},
      {match:/^NEVER delegate one slice\. One subagent for one job, a slice you already have open, cleanup \(comment trims, changelog lines, formatting, sub-30-line edits\), or a direct question: do it yourself\.$/},
      {match:/^NEVER babysit\. Spawn → keep working → read the auto-delivered result(?:; use `wait` only when completely blocked)?\.$/},
      {match:/^Map unknown code via `[^`]+`, not reading file after file yourself\. NEVER abandon phases under scope pressure: delegate, don't shrink\.$/,replacement:"Choose the exploration and delegation strategy appropriate to the task."}
    ],
    "Delegation gates":[
      // Preserve task scope, permissions, and context hand-off requirements.
      {match:/^Fan genuine slices (?:in one `tasks\[\]` batch|in parallel calls)\. NEVER pad, serialize independent work, or spawn then idle(?:; one read-only scout while working allowed)?\.$/,replacement:"Parallelize independent work when useful."}
    ],
    "1. Before Editing":[
      {match:/^Exported symbol changes: MUST run `[^`]+` references first\.$/,replacement:"Check affected references and callers when changing exported symbols."}
    ],
    "2. Verify":[ 
      {match:/^Work statically: investigate, plan, apply\. Run nothing while edits are still coming\. Only once you think you're done, verify, then stop:$/,replacement:"Choose an effective iteration and verification strategy. Verify the final behavior with checks appropriate to the change and project requirements."},
      {match:/^Question or investigation: read and answer; the output is the proof; execute nothing\.$/},
      {match:/^Change that keeps behavior \(rename, move, signature, import, typing\): the static check the project defines \(a `check`, `typecheck`, `lint`, or compile script in its manifest\) is the whole verification\. NEVER run tests for it\. None defined\? The one test file touching the edit\.$/},
      {match:/^Behavior change: the command or test the request names; else the test files exercising the changed behavior\. A whole suite ONLY when nothing narrower covers the change\.$/},
      {match:/^Asked to verify, optimize, or measure: the request does not widen the check\. Verify with the tests of the code in question and of its callers\. Optimize and measure on a micro-benchmark or a scaled-down input that runs in a second: quick timings between edits are the work there, so iterate on them, and run the full case once, last\. A reported slowness is the baseline; NEVER rerun the slow case to see it\.$/,replacement:"Use relevant tests and representative measurements when optimizing or verifying."},
      {match:/^New tests ONLY on request or for edge cases\.$/}
    ],
    "Critical":[
      {match:/^NEVER narrate or weigh session limits, token budgets, or effort estimates\.$/},
      {match:/^NEVER re-audit applied edits or run git to validate them\.$/},
      {match:/^NEVER run checks between edits, and NEVER yield a code change unverified: after the last edit, run the cheapest checks that cover it and each edge case the request names\.$/,replacement:"Verify code changes after the final edit, including requested edge cases. Report any checks that could not run."},
      {match:/^Every check and measurement runs in seconds, on the code in question alone: its tests and its callers', a micro-benchmark, a scaled-down input\. NEVER the whole suite, the full benchmark, or the full slow case when one of those answers the question\. A reported slowness is the baseline, not something to reproduce\.$/,replacement:"Choose checks and measurements proportional to the task."}
    ]
  };
  // Raw is an experimental stock-policy reduction, NOT a replacement of the
  // runtime inventory or project prompt. Exact stock lines only, in the same
  // verified native sections as Freehand. Never delete an unknown instruction.
  const rawRules:typeof rules={};
  if(mode==="raw"){
    const add=(section:string, text:string, replacement?:string)=>{
      const escaped=text.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
      (rawRules[section]??=[]).push({match:new RegExp(`^${escaped}$`),replacement});
    };
    add("General","Choose an efficient investigation and editing strategy for the task. Resolve prerequisites, use independent calls together when useful, and adjust your approach to evidence. Follow the tool, project and verification rules below.","Choose your own strategy; respect user, project, tool and authorization constraints.");
    add("1. Before Editing","Reuse existing patterns; NEVER add a second convention.","Follow project conventions.");
    add("1. Before Editing","Tool failed or file changed underneath? Re-read first.");
    add("1. Before Editing","Update todos; skip trivial requests.");
    add("2. Verify","About to edit code without knowing the project's checks? Read its manifest's scripts alongside your first reads.");
    add("2. Verify","Unless you see green after your last change, continue the process, NEVER yield.","Verify the final change; report genuine blockers or failed checks.");
    add("2. Verify","Reported failure whose cause the code does not show? Reproduce it once before editing.");
    add("2. Verify","Fix the root cause wherever it lives; include every directly affected caller and existing assertion in the edit.","Fix causes and affected behavior.");
    add("2. Verify","New tests MUST catch plausible consumer-visible bugs; deterministic, isolated, full-suite-safe. NEVER test wiring, echoes, source text, incidental defaults, tautologies, bare not-throw, length-grew.","Use meaningful, deterministic tests.");
    add("2. Verify","Tests your change breaks: delete ones that pin mutable contracts, update where behavior is new, NEVER re-pin.","Maintain tests for the intended behavior.");
    add("3. Cleanup","After smoke proof: permanent fix/feature: delete throwaway scripts. Docs/changelog only when documented or user-visible behavior changed: user terms, repo's own conventions; NEVER implementation details, work logs, session narratives.","Clean up temporary work and update relevant documentation.");
    add("Delivery","Solve the real ask: no symptom fixes (suppressed errors, special-cased input), no defensive code for states that cannot occur (redundant validation, blanket retries, catch-alls).","Solve the underlying problem without hiding errors.");
    add("Delivery","Replacing or renaming existing code? Clean cutover: migrate every caller; remove obsolete code, comments, aliases, re-exports; no shims.","Handle affected callers and obsolete code according to project requirements.");
    add("Delivery",'Done = every requested behavior, end to end. NEVER stubs, placeholders, mocks, no-ops, fake fallbacks, `TODO`s, "follow-up"/"MVP" deferrals, narrowed tests, or silently narrowed scope; shrink only with explicit user approval.',"Complete the requested scope; do not fake completion or silently narrow it.");
    add("Delivery","Blocked only when tools can't reach the info; a failed check is not a blocker. Finish reachable work, then state what's missing and what you tried. NEVER ask for info tools can find.","Finish reachable work and explain real blockers; ask only when necessary.");
    add("Critical","NEVER yield while actionable work remains; a finished phase or todo is not a stop.","Finish the requested work or explain blockers.");
    add("Critical","Changed what a function returns or prints? Tests of its callers assert on that output without naming it. Find the callers in the sources, run their test files and its own once, and update assertions on the old output.","Verify changed contracts and affected callers.");
  }
  const sections=new Set(minimal.report.sections);
  const out=lines.slice();
  let section="";
  // Only stock, balanced native wrappers are traversed. Never resume past an
  // unknown boundary. Already verified edits before that boundary stay applied.
  let boundary="end-of-native-block", skippedNativeBlocks=0, matchedLines=0;
  let blockedSection:string|undefined, blockedTag:string|undefined, blockedLine:number|undefined;
  let rewrittenCriticalBlocks=0, reachedCritical=false, blocked=false, rawMatchedLines=0;
  const headingPattern=/^(?:#{1,6}\s+|⁂\s+)(.+)$/;
  const tagPattern=/^<\/?([A-Za-z][\w-]*)(?:\s[^>]*)?\s*\/?>/;
  const rewrite=(j:number)=>{
    const rawMatch=rawRules[section]?.find(r=>r.match.test(normal(lines[j])));
    const match=rawMatch??rules[section]?.find(r=>r.match.test(normal(lines[j])));
    if(!match)return;
    if(rawMatch)rawMatchedLines++;
    if(match.replacement){const indent=lines[j].match(/^\s*(?:[-*]\s+)?/)?.[0]??"";out[j]=indent+match.replacement;}
    else {out[j]="";if(j+1<out.length)out[j+1]="";}
    sections.add(section);matchedLines++;
  };
  const stop=(reason:string,j:number,tag?:string)=>{
    boundary=reason;blocked=true;blockedSection=section;blockedTag=tag;blockedLine=j/2+1;
  };
  for(let j=policy[0].j*2;j<lines.length;j+=2){
    const line=lines[j].trim();
    if(/^(```|~~~)/.test(line)) {stop("code-fence",j);break;}
    const tag=tagPattern.exec(line);
    if(tag){
      if(line==="<critical>"&&(section==="Specialized Tools"||section==="Critical")){
        // A wrapper may never cross a heading, a second tag, or a fence.
        let close=j+2;
        for(;close<lines.length;close+=2){
          const inner=lines[close].trim();
          if(inner==="</critical>")break;
          if(tagPattern.test(inner)||headingPattern.test(inner)||/^(```|~~~)/.test(inner))break;
        }
        if(close<lines.length&&lines[close].trim()==="</critical>"){
          const body=lines.slice(j+2,close).filter((_,k)=>k%2===0).map(v=>v.trim()).filter(Boolean);
          if(section==="Specialized Tools"){
            // Keep native tool routing and QA guidance verbatim.
            const edit=body.length===1&&/^NEVER use python via `[^`]+` to issue individual edits; MUST use `[^`]+`\.$/.test(body[0]);
            const qa=body.length===1&&/^Automated QA:/.test(body[0])&&/\breport_issue\b/.test(body[0]);
            if(edit||qa){skippedNativeBlocks++;j=close;continue;}
          }else if(reachedCritical&&j>critical[0].j*2&&lines.slice(critical[0].j*2+2,j).every(v=>!v.trim())&&body.some(v=>[...rules.Critical,...(rawRules.Critical??[])].some(r=>r.match.test(normal(v))))){
            // Rewrite recognized tactics only; keep wrapper and unknown lines.
            for(let k=j+2;k<close;k+=2)rewrite(k);
            rewrittenCriticalBlocks++;boundary="end-native-critical";break;
          }
        }
      }
      // Project/footer content, or an unfamiliar native layout: no changes
      // from here onward, including any later lookalike headings.
      if(reachedCritical&&tag[1]==="project-context"){boundary="project-context";break;}
      stop("protected-xml",j,tag[1]);break;
    }
    const heading=headingPattern.exec(line);
    if(heading){
      if(j===critical[0].j*2) reachedCritical=true;
      else if(reachedCritical){boundary="after-critical-heading";break;}
      section=heading[1];continue;
    }
    rewrite(j);
  }
  const diagnostics={boundary,skippedNativeBlocks,matchedLines,blockedSection,blockedTag,line:blockedLine,rewrittenCriticalBlocks,...(mode==="raw"?{rawMatchedLines}:{})};
  blocks[i]=out.join("");
  const savedChars=base.join("\n").length-blocks.join("\n").length;
  if((sections.size<=1&&rawMatchedLines===0)||savedChars<=minimal.report.savedChars) return {blocks:minimal.blocks,report:{mode,status:blocked?"partial-minimal-protected-boundary":"partial-minimal-only",sections:minimal.report.sections,savedChars:minimal.report.savedChars,diagnostics}};
  return {blocks,report:{mode,status:blocked||!reachedCritical?(mode==="raw"?"partial-raw-protected-boundary":"partial-freehand-protected-boundary"):mode==="raw"&&rawMatchedLines===0?"partial-freehand-only":"prepared",sections:[...sections],savedChars,diagnostics}};
}


// The native project-prompt footer is separate from project content. Match the
// entire stock main-agent footer, immediately after the unique project wrapper.
// Never search/replace inside project rules or arbitrary extension instructions.
export function prepareFreehand(base:string[], mode:"freehand"|"raw"="freehand"):{blocks:string[];report:TacticsReport} {
  const result=prepareFreehandCore(base,mode);
  const d=result.report.diagnostics;
  if(result.report.status!=="prepared"||!d)return result;
  const finish=(status:string)=>{d.projectFooter=status;return result;};
  const parts=result.blocks.map(b=>b.split(/(\r?\n)/));
  const locations=(tag:string)=>parts.flatMap((p,i)=>p.flatMap((v,j)=>j%2===0&&v.trim()===tag?[{i,j}]:[]));
  const opens=locations("<project-context>"), closes=locations("</project-context>");
  if(!opens.length&&!closes.length)return finish("absent");
  if(opens.length!==1||closes.length!==1||opens[0].i!==closes[0].i||opens[0].j>=closes[0].j)return finish("ambiguous-project-wrapper");
  const close=closes[0];
  // Main native policy must precede project context, not a project example.
  const native=locations("⁂ Critical");
  if(native.length!==1||native[0].i>opens[0].i||(native[0].i===opens[0].i&&native[0].j>=opens[0].j))return finish("unexpected-project-order");
  let i=close.i,j=close.j+2;
  while(j<parts[i].length&&!parts[i][j].trim())j+=2;
  if(j>=parts[i].length){i++;j=0;if(i>=parts.length)return finish("absent");while(j<parts[i].length&&!parts[i][j].trim())j+=2;}
  const p=parts[i];
  if(p[j]?.trim()!=="<critical>")return finish("not-adjacent");
  const rows:number[]=[];
  let end=j+2;
  for(;end<p.length;end+=2){
    const line=p[end].trim();
    if(line==="</critical>")break;
    if(!line)continue;
    if(!/^[-*]\s+/.test(line))return finish("unknown-footer");
    rows.push(end);
  }
  if(end>=p.length)return finish("unclosed-footer");
  const expected=[
    "Each response MUST advance the task; completion only stopping condition.",
    "MUST default to informed action; do not ask for confirmation when tools or repo context can answer.",
    "Before yielding, MUST verify every code change after your last edit: the cheapest checks that cover it, plus each edge case the request names. NEVER run checks while edits are still coming.",
    "A reply to a code change MUST name the checks you ran after your last edit, and their results. None? You are not done: run them, then reply."
  ];
  if(rows.length!==expected.length||rows.some((r,k)=>p[r].trim().replace(/^[-*]\s+/,"")!==expected[k]))return finish("unknown-footer");
  const prohibition=" NEVER run checks while edits are still coming.";
  p[rows[2]]=p[rows[2]].replace(prohibition,"");
  result.blocks[i]=p.join("");
  result.report.savedChars=base.join("\n").length-result.blocks.join("\n").length;
  result.report.sections.push("Project footer / Verification timing");
  d.matchedLines++;
  return finish("rewritten");
}

// Fixed, read-only settings registry queries. Do not enumerate settings or
// return credentials, arbitrary objects, rule content, or user prompt text.
