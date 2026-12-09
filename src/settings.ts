import {execFile} from "node:child_process";
import {basename} from "node:path";
// V40: Native plugin configuration. OMP owns reading/merging/writing its settings.
// This adapter only consumes allowlisted preference fields. Neither project settings
// nor a preset can create an effort grant, an assistant grant, or a dynamic tool grant.
export const PLUGIN_NAME = "omp-freehand";
export const SETTINGS_SCHEMA = {
  preset:{type:"enum",values:["inherit","native","balanced","autonomous","raw","off"],default:"inherit",description:"Autonomy preset; inherit keeps the saved profile. Presets never create grants. Run /freehand settings reload after edits."},
  promptMode:{type:"enum",values:["inherit","normal","minimal","freehand","raw"],default:"inherit",description:"Prompt style override. An explicit --system-prompt-template still takes precedence."},
  toolProfile:{type:"enum",values:["inherit","native","hybrid","bash","off"],default:"inherit",description:"Native tool selection profile. Never widens a restricted or off profile; dynamic grants stay explicit."},
  skillMode:{type:"enum",values:["inherit","catalog","full"],default:"inherit",description:"Verified skill catalog (compact) or full native skill descriptions."},
  memoryMode:{type:"enum",values:["inherit","native","lean"],default:"inherit",description:"Memory tool exposure in the hybrid profile only; the native memory backend is unchanged."},
  telemetry:{type:"enum",values:["inherit","manual","auto","adaptive","ui"],default:"inherit",description:"auto: periodic pulse; adaptive: silent until pressure, bloat, or cold-cache model switch; ui: Tern/TUI widget only; manual: on request."},
  telemetryInterval:{type:"number",min:1,max:128,step:1,default:8,description:"Minimum completed turns between pulse updates (1-128)."},
  contextEditing:{type:"enum",values:["inherit","enabled","paused"],default:"inherit",description:"enabled applies saved reversible overlays; paused bypasses them without deleting history."},
  discovery:{type:"enum",values:["inherit","essential","discoverable"],default:"inherit",description:"Native tool presentation (essential top-level or discoverable). Restart OMP to apply."},
  statusIndicator:{type:"boolean",default:true,description:"Show the compact FH status in the OMP/Tern status bar (interactive UI only)."},
  quietStartup:{type:"boolean",default:true,description:"Suppress the routine Freehand startup notification."},
  promptCache:{type:"boolean",default:true,description:"Reuse exact verified prompt/skill projections within the session (local CPU only)."},
  pressureThreshold:{type:"number",min:0,max:95,step:5,default:60,description:"Context percent where the pulse adds reclaimable tool-result hotspots. 0 disables the hint."},
} as const;
export type NativePreferences = Partial<{-readonly [K in keyof typeof SETTINGS_SCHEMA]:string|number|boolean}>;
export type SettingsSnapshot = {status:"native"|"unavailable"|"invalid"|"standalone"; preferences:NativePreferences; ignored:string[]; reason?:string; transport?:"native-api"|"native-cli"|"injected"};
export const DEFAULT_UI = {telemetryInterval:8,statusIndicator:true,quietStartup:true,promptCache:true,uiTelemetry:false,adaptiveTelemetry:false,pressureThreshold:60} as const;
export const PRESETS = {
  native:{profile:"context",promptMode:"normal",skillMode:"full",memoryMode:"native",autoTelemetry:false},
  balanced:{profile:"context",promptMode:"minimal",skillMode:"catalog",memoryMode:"native",autoTelemetry:true},
  autonomous:{profile:"context",promptMode:"freehand",skillMode:"catalog",memoryMode:"native",autoTelemetry:true},
  raw:{profile:"context",promptMode:"raw",skillMode:"catalog",memoryMode:"native",autoTelemetry:true},
  off:{profile:"off",promptMode:"normal",skillMode:"full",memoryMode:"native",autoTelemetry:false},
} as const;
export function validateNativePreferences(value:unknown):SettingsSnapshot {
  if(!value||typeof value!=="object"||Array.isArray(value))return {status:"invalid",preferences:{},ignored:[],reason:"Native reader did not return a settings object."};
  const preferences:NativePreferences={},ignored:string[]=[];
  for(const key of Object.keys(SETTINGS_SCHEMA) as (keyof typeof SETTINGS_SCHEMA)[]) {
    if(!Object.prototype.hasOwnProperty.call(value,key))continue;
    const field=SETTINGS_SCHEMA[key],v=(value as Record<string,unknown>)[key];
    const ok=field.type==="enum"?typeof v==="string"&&(field.values as readonly string[]).includes(v):field.type==="boolean"?typeof v==="boolean":typeof v==="number"&&Number.isInteger(v)&&v>=field.min&&v<=field.max;
    if(ok)preferences[key]=v as any; else ignored.push(key);
  }
  // Unknown keys, including grants, deliberately never enter the projection.
  return {status:"native",preferences,ignored};
}
async function readThroughNativeCli(cwd:string):Promise<unknown> {
  // Only a known native executable by default. PATH fallback requires explicit
  // operator opt-in. Never invoke a shell, write settings, or launch inference.
  const direct=/^omp(?:\.exe)?$/i.test(basename(process.execPath));
  if(!direct&&process.env.OMP_FREEHAND_NATIVE_CLI!=="1")throw new Error("No verified native executable");
  // Do not accidentally read another profile when a CLI --profile is present.
  if(process.argv.some(a=>a==="--profile"||a.startsWith("--profile=")))throw new Error("Explicit profile scope cannot be guaranteed");
  const executable=direct?process.execPath:"omp";
  const raw=await new Promise<string>((resolve,reject)=>execFile(executable,["plugin","config","list",PLUGIN_NAME,"--json"],{cwd,timeout:5000,maxBuffer:256*1024,windowsHide:true,encoding:"utf8",shell:false},(error,stdout)=>error?reject(error):resolve(stdout)));
  const parsed=JSON.parse(raw.replace(/^\uFEFF/,""));
  if(!parsed||typeof parsed.settings!=="object"||Array.isArray(parsed.settings)||parsed.schema?.preset?.type!=="enum"||parsed.schema?.telemetry?.type!=="enum")throw new Error("Native CLI response schema mismatch");
  return parsed.settings;
}
export async function readNativeSettings(cwd:string,enabled:boolean,reader?: (name:string,cwd:string)=>Promise<unknown>):Promise<SettingsSnapshot> {
  if(!enabled)return {status:"standalone",preferences:{},ignored:[]};
  if(typeof cwd!=="string"||!cwd)return {status:"unavailable",preferences:{},ignored:[],reason:"No native project scope."};
  if(reader){try{return {...validateNativePreferences(await reader(PLUGIN_NAME,cwd)),transport:"injected"};}catch{return {status:"unavailable",preferences:{},ignored:[],reason:"Native settings reader failed."};}}
  try {
    // Narrow exported loader subpath first, with package facade fallback.
    let mod:any;
    try{mod=await import("@oh-my-pi/pi-coding-agent/extensibility/plugins/loader");}catch{mod=await import("@oh-my-pi/pi-coding-agent/extensibility/plugins");}
    if(typeof mod.getPluginSettings!=="function")throw new Error("Native reader not exported");
    return {...validateNativePreferences(await mod.getPluginSettings(PLUGIN_NAME,cwd)),transport:"native-api"};
  } catch {
    try{return {...validateNativePreferences(await readThroughNativeCli(cwd)),transport:"native-cli"};}
    catch{return {status:"unavailable",preferences:{},ignored:[],reason:"Native plugin settings API and verified CLI fallback unavailable. Legacy profile remains authoritative; no lockfile fallback or writes."};}
  }
}
export function effectiveUi(p:NativePreferences){return {telemetryInterval:typeof p.telemetryInterval==="number"?p.telemetryInterval:8,statusIndicator:p.statusIndicator!==false,quietStartup:p.quietStartup!==false,promptCache:p.promptCache!==false,uiTelemetry:p.telemetry==="ui",adaptiveTelemetry:p.telemetry==="adaptive",pressureThreshold:typeof p.pressureThreshold==="number"?p.pressureThreshold:60};}
export function loadMode(p:NativePreferences,env=process.env.OMP_FREEHAND_DISCOVERABLE):"essential"|"discoverable" {return env==="1"?"discoverable":env==="0"?"essential":p.discovery==="discoverable"?"discoverable":"essential";}
// The selected legacy row is already exact-model matched by the original V36 runtime.
// Native preferences cannot resurrect an unmatched model or create authorization.
export function mergePreferences<T extends {version:1;profile:string;promptMode:string;skillMode:string;memoryMode:string;autoTelemetry:boolean;effortGrant:unknown;customTools?:string[]}>(base:T|null|undefined,unmatched:boolean,p:NativePreferences):T|null|undefined {
  if(unmatched)return undefined;
  const hasOverride=["preset","promptMode","toolProfile","skillMode","memoryMode","telemetry"].some(k=>p[k as keyof NativePreferences]!==undefined&&p[k as keyof NativePreferences]!=="inherit");
  if(!hasOverride)return base;
  const original=base??({version:1,profile:"context",promptMode:"normal",skillMode:"full",memoryMode:"lean",autoTelemetry:false,effortGrant:null} as T);
  const preset=typeof p.preset==="string"&&Object.prototype.hasOwnProperty.call(PRESETS,p.preset)?PRESETS[p.preset as keyof typeof PRESETS]:null;
  const out:{profile:string;promptMode:string;skillMode:string;memoryMode:string;autoTelemetry:boolean;effortGrant:unknown;[key:string]:unknown}={...original,...preset};
  if(p.promptMode&&p.promptMode!=="inherit")out.promptMode=String(p.promptMode);
  if(p.toolProfile&&p.toolProfile!=="inherit")out.profile=p.toolProfile==="native"?"context":String(p.toolProfile);
  if(p.skillMode&&p.skillMode!=="inherit")out.skillMode=String(p.skillMode);
  if(p.memoryMode&&p.memoryMode!=="inherit")out.memoryMode=String(p.memoryMode);
  if(p.telemetry&&p.telemetry!=="inherit")out.autoTelemetry=p.telemetry==="auto";
  if(p.preset==="off"||p.toolProfile==="off"||base?.profile==="off")out.profile="off";
  if(out.profile==="off")out.effortGrant=null;
  // Never widen a legacy restricted selection from project-influenced settings;
  // widening requires an explicit user slash command. Native settings can narrow.
  if(base?.profile==="custom"||base?.profile==="bash"||base?.profile==="hybrid"){
    if(out.profile!=="off"&&out.profile!==base.profile)out.profile=base.profile;
  }
  return out as T;
}
