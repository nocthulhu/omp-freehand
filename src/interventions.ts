import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, lstatSync, unlinkSync, rmdirSync, mkdirSync, renameSync, readdirSync, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, isAbsolute, dirname } from "node:path";


export const INTERVENTION_SETTINGS = [
  "advisor.enabled", "advisor.reviewMode", "advisor.reviewInterval", "advisor.syncBacklog", "advisor.continueSeverity",
  "todo.reminders", "todo.midRunNudges", "todo.remindersMax",
  "ttsr.enabled", "ttsr.interruptMode", "ttsr.judge", "ttsr.contextMode", "ttsr.builtinRules",
  "autolearn.enabled", "autolearn.autoContinue", "ratchet.enabled"
] as const;
export function readInterventionSettings(scope:unknown,lookup:(id:string)=>any) {
  const settings:Record<string,unknown>={};
  for(const id of INTERVENTION_SETTINGS) {
    let provenance:string|null=null;
    try {
      const handle=lookup(id);
      if(!handle){settings[id]={status:"unknown-setting"};continue;}
      if(typeof handle.get!=="function"){settings[id]={status:"unavailable"};continue;}
      const source=typeof handle.provenance==="function"?handle.provenance(scope):null;
      provenance=typeof source==="string"&&["env","runtime","overlay","project","global","default"].includes(source)?source:null;
      const v=handle.get(scope);
      if(v===null||v===undefined){settings[id]={status:"unset",provenance};continue;}
      const value=typeof v==="boolean"||(typeof v==="number"&&Number.isFinite(v))||(typeof v==="string"&&v.length<=80&&/^[a-zA-Z0-9._:/-]+$/.test(v))?v:null;
      settings[id]=value===null?{status:"unavailable",provenance}:{status:"read",value,provenance};
    } catch {settings[id]={status:"unavailable",provenance};}
  }
  return settings;
}
