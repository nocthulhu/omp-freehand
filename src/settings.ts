import {execFile} from "node:child_process";
import {basename} from "node:path";
import {schemaDescription} from "./setting-docs.ts";
// V40: Native plugin configuration. OMP owns reading/merging/writing its settings.
// This adapter only consumes allowlisted preference fields. Neither project settings
// nor a preset can create an effort grant, an assistant grant, or a dynamic tool grant.
export const PLUGIN_NAME = "omp-freehand";
// Presets a session can resolve to. stock means Freehand stays out of that
// session entirely (stock OMP prompt, tools, and settings).
export const RULE_PRESETS = ["stock","native","balanced","autonomous","raw","off","freehand","hybrid"] as const;
export type RulePreset = typeof RULE_PRESETS[number];
export const SETTINGS_SCHEMA = {
  preset:{type:"enum",values:["inherit",...RULE_PRESETS],default:"inherit",description:schemaDescription("preset")},
  promptMode:{type:"enum",values:["inherit","normal","minimal","freehand","descriptive","raw"],default:"inherit",description:schemaDescription("promptMode")},
  promptProjectContext:{type:"boolean",default:true,description:schemaDescription("promptProjectContext")},
  toolProfile:{type:"enum",values:["inherit","native","hybrid","bash","off"],default:"inherit",description:schemaDescription("toolProfile")},
  agents:{type:"string",default:"main",description:schemaDescription("agents")},
  models:{type:"string",default:"",description:schemaDescription("models")},
  skillMode:{type:"enum",values:["inherit","catalog","full","off"],default:"inherit",description:schemaDescription("skillMode")},
  memoryMode:{type:"enum",values:["inherit","native","lean"],default:"inherit",description:schemaDescription("memoryMode")},
  cues:{type:"enum",values:["inherit","on","off"],default:"inherit",description:schemaDescription("cues")},
  reminders:{type:"enum",values:["inherit","native","off"],default:"inherit",description:schemaDescription("reminders")},
  ttsr:{type:"enum",values:["inherit","native","off"],default:"inherit",description:schemaDescription("ttsr")},
  intentTracing:{type:"enum",values:["inherit","native","off"],default:"inherit",description:schemaDescription("intentTracing")},
  bashOutput:{type:"enum",values:["inherit","native","raw"],default:"inherit",description:schemaDescription("bashOutput")},
  autoPrune:{type:"enum",values:["inherit","native","off"],default:"inherit",description:schemaDescription("autoPrune")},
  telemetry:{type:"enum",values:["inherit","manual","auto","adaptive","ui","meter"],default:"inherit",description:schemaDescription("telemetry")},
  meterStyle:{type:"enum",values:["inherit","freehand","percent"],default:"inherit",description:schemaDescription("meterStyle")},
  editTiming:{type:"enum",values:["inherit","immediate","cache-aware"],default:"inherit",description:schemaDescription("editTiming")},
  telemetryInterval:{type:"number",min:1,max:128,step:1,default:8,description:schemaDescription("telemetryInterval")},
  contextAccess:{type:"enum",values:["inherit","tool","file","both"],default:"inherit",description:schemaDescription("contextAccess")},
  transcriptScope:{type:"enum",values:["inherit","safe","full"],default:"inherit",description:schemaDescription("transcriptScope")},
  contextEditing:{type:"enum",values:["inherit","enabled","paused"],default:"inherit",description:schemaDescription("contextEditing")},
  discovery:{type:"enum",values:["inherit","essential","discoverable"],default:"inherit",description:schemaDescription("discovery")},
  compaction:{type:"enum",values:["inherit","native","last-resort","freehand"],default:"inherit",description:schemaDescription("compaction")},
  compactionReserve:{type:"number",min:50,max:99,step:1,default:95,description:schemaDescription("compactionReserve")},
  statusIndicator:{type:"boolean",default:true,description:schemaDescription("statusIndicator")},
  quietStartup:{type:"boolean",default:true,description:schemaDescription("quietStartup")},
  promptCache:{type:"boolean",default:true,description:schemaDescription("promptCache")},
  pressureThreshold:{type:"number",min:0,max:95,step:5,default:60,description:schemaDescription("pressureThreshold")},
} as const;
export type NativePreferences = Partial<{-readonly [K in keyof typeof SETTINGS_SCHEMA]:string|number|boolean}>;
export type NativeSettingKey = keyof typeof SETTINGS_SCHEMA;
export type NativeSettingValue = string|number|boolean;
export type NativeSettingWriter = (name:string,cwd:string,key:NativeSettingKey,value:NativeSettingValue)=>Promise<void>;
export type SettingsSnapshot = {status:"native"|"unavailable"|"invalid"|"standalone"; preferences:NativePreferences; ignored:string[]; reason?:string; transport?:"native-api"|"native-cli"|"injected"};
export type CueMode = "on"|"off";
export type ContextAccess = "tool"|"file"|"both";
export type TranscriptScope = "safe"|"full";
export type CompactionMode = "native"|"last-resort"|"freehand";
export type RemindersMode = "native"|"off";
export type TtsrMode = "native"|"off";
export type IntentTracingMode = "native"|"off";
export type BashOutputMode = "native"|"raw";
export type AutoPruneMode = "native"|"off";
export type MeterStyle = "freehand"|"percent";
export type EditTiming = "immediate"|"cache-aware";
export type ResolvedModeSettings = {cues:CueMode;meter:boolean;meterStyle:MeterStyle;editTiming:EditTiming;contextAccess:ContextAccess;transcriptScope:TranscriptScope;compactionMode:CompactionMode;compactionReserve:number;promptProjectContext:boolean;reminders:RemindersMode;ttsr:TtsrMode;intentTracing:IntentTracingMode;bashOutput:BashOutputMode;autoPrune:AutoPruneMode};
// Structural base for per-model/profile defaults. Missing or "inherit" native
export type ModeSettingsBase = Partial<ResolvedModeSettings>&{telemetry?:string;compaction?:"native"|"last-resort"|"freehand"};
export function resolveModeSettings(p:NativePreferences,base?:ModeSettingsBase|null):ResolvedModeSettings {
  const preset=typeof p.preset==="string"&&Object.prototype.hasOwnProperty.call(PRESETS,p.preset)?PRESETS[p.preset as keyof typeof PRESETS]:null;
  const b:ModeSettingsBase={...(base??{}),...(preset??{})};
  const cues:CueMode=p.cues==="on"||p.cues==="off"?p.cues:b.cues==="on"||b.cues==="off"?b.cues:"on";
  const telemetry=typeof p.telemetry==="string"&&p.telemetry!=="inherit"?p.telemetry:null;
  const meter=telemetry!==null?telemetry==="meter":typeof b.meter==="boolean"?b.meter:typeof b.telemetry==="string"&&b.telemetry!=="inherit"?b.telemetry==="meter":false;
  const contextAccess:ContextAccess=p.contextAccess==="tool"||p.contextAccess==="file"||p.contextAccess==="both"?p.contextAccess:b.contextAccess==="tool"||b.contextAccess==="file"||b.contextAccess==="both"?b.contextAccess:"tool";
  const compactionAllowed=(v:unknown):v is CompactionMode=>v==="native"||v==="last-resort"||v==="freehand";
  const compactionMode:CompactionMode=compactionAllowed(p.compaction)?p.compaction:compactionAllowed(b.compactionMode)?b.compactionMode:compactionAllowed(b.compaction)?b.compaction:"native";
  const transcriptScope:TranscriptScope=p.transcriptScope==="safe"||p.transcriptScope==="full"?p.transcriptScope:b.transcriptScope==="safe"||b.transcriptScope==="full"?b.transcriptScope:"safe";
  const reserve=(v:unknown):v is number=>typeof v==="number"&&Number.isInteger(v)&&v>=50&&v<=99;
  const compactionReserve=reserve(p.compactionReserve)?p.compactionReserve:reserve(b.compactionReserve)?b.compactionReserve:95;
  const promptProjectContext=typeof p.promptProjectContext==="boolean"?p.promptProjectContext:typeof b.promptProjectContext==="boolean"?b.promptProjectContext:true;
  const reminders:RemindersMode=p.reminders==="off"?"off":p.reminders==="native"?"native":b.reminders==="off"?"off":"native";
  const ttsr:TtsrMode=p.ttsr==="off"?"off":p.ttsr==="native"?"native":b.ttsr==="off"?"off":"native";
  const intentTracing:IntentTracingMode=p.intentTracing==="off"?"off":p.intentTracing==="native"?"native":b.intentTracing==="off"?"off":"native";
  const bashOutput:BashOutputMode=p.bashOutput==="raw"?"raw":p.bashOutput==="native"?"native":b.bashOutput==="raw"?"raw":"native";
  const autoPrune:AutoPruneMode=p.autoPrune==="off"?"off":p.autoPrune==="native"?"native":b.autoPrune==="off"?"off":"native";
  const meterStyle:MeterStyle=p.meterStyle==="freehand"?"freehand":p.meterStyle==="percent"?"percent":b.meterStyle==="freehand"?"freehand":"percent";
  const editTiming:EditTiming=p.editTiming==="cache-aware"?"cache-aware":p.editTiming==="immediate"?"immediate":b.editTiming==="cache-aware"?"cache-aware":"immediate";
  return {cues,meter,meterStyle,editTiming,contextAccess,transcriptScope,compactionMode,compactionReserve,promptProjectContext,reminders,ttsr,intentTracing,bashOutput,autoPrune};
}
export const DEFAULT_UI = {telemetryInterval:8,statusIndicator:true,quietStartup:true,promptCache:true,uiTelemetry:false,adaptiveTelemetry:false,pressureThreshold:60,cues:"on" as CueMode,meter:false,meterStyle:"percent" as MeterStyle,editTiming:"immediate" as EditTiming,contextAccess:"tool" as ContextAccess,transcriptScope:"safe" as TranscriptScope,compactionMode:"native" as CompactionMode,compactionReserve:95,promptProjectContext:true,reminders:"native" as RemindersMode,ttsr:"native" as TtsrMode,intentTracing:"native" as IntentTracingMode,bashOutput:"native" as BashOutputMode,autoPrune:"native" as AutoPruneMode} as const;
export const PRESETS = {
  native:{profile:"context",promptMode:"normal",skillMode:"full",memoryMode:"native",autoTelemetry:false},
  balanced:{profile:"context",promptMode:"minimal",skillMode:"catalog",memoryMode:"native",autoTelemetry:true},
  autonomous:{profile:"context",promptMode:"freehand",skillMode:"catalog",memoryMode:"native",autoTelemetry:true},
  raw:{profile:"context",promptMode:"raw",skillMode:"catalog",memoryMode:"native",autoTelemetry:true},
  off:{profile:"off",promptMode:"normal",skillMode:"full",memoryMode:"native",autoTelemetry:false},
  // True Freehand: bash-only native surface, descriptive prompt, transcript
  // and FreeHand compaction (window - 16384), raw bash output. Presets never create grants.
  freehand:{profile:"bash",promptMode:"descriptive",skillMode:"catalog",memoryMode:"native",autoTelemetry:true,telemetry:"meter",meter:true,cues:"off",contextAccess:"file",transcriptScope:"safe",compaction:"freehand",compactionMode:"freehand",compactionReserve:95,promptProjectContext:true,reminders:"off",ttsr:"off",intentTracing:"off",bashOutput:"raw",autoPrune:"native",meterStyle:"freehand",editTiming:"immediate"},
  hybrid:{profile:"hybrid",promptMode:"descriptive",skillMode:"catalog",memoryMode:"native",autoTelemetry:true,telemetry:"meter",meter:true,cues:"off",contextAccess:"both",transcriptScope:"safe",compaction:"freehand",compactionMode:"freehand",compactionReserve:95,promptProjectContext:true,reminders:"off",ttsr:"off",intentTracing:"off",bashOutput:"raw",autoPrune:"native",meterStyle:"freehand",editTiming:"immediate"},
} as const;
type NativeSettingField = (typeof SETTINGS_SCHEMA)[NativeSettingKey];
export type AgentScope = {main:boolean;all:boolean;names:string[];presets:Record<string,RulePreset>};
const isRulePreset=(v:string):v is RulePreset=>(RULE_PRESETS as readonly string[]).includes(v);
export function parseAgentScope(text:unknown):AgentScope|{error:string} {
  if(typeof text!=="string")return {error:"Use a comma-separated list of main, all, or subagent names."};
  const tokens=text.split(",").map(token=>token.trim().toLowerCase()).filter(Boolean);
  if(!tokens.length)return {error:"Use at least one of main, all, or a subagent name."};
  const names:string[]=[],presets:Record<string,RulePreset>={};
  for(const token of tokens){
    const [rawName,rawPreset,...rest]=token.split("=").map(part=>part.trim());
    if(rest.length||!/^[a-z0-9_-]+$/.test(rawName))return {error:`Invalid agent token "${token}"; use lowercase letters, digits, _ or -, optionally followed by =preset.`};
    if(rawPreset!==undefined){
      if(!isRulePreset(rawPreset))return {error:`Unknown preset "${rawPreset}" for ${rawName}; use one of ${RULE_PRESETS.join(", ")}.`};
      if(presets[rawName]&&presets[rawName]!==rawPreset)return {error:`${rawName} has two presets.`};
      presets[rawName]=rawPreset;
    }
    if(!names.includes(rawName))names.push(rawName);
  }
  return {main:names.includes("main"),all:names.includes("all"),names:names.filter(name=>name!=="main"&&name!=="all"),presets};
}
export function formatAgentScope(scope:AgentScope):string {
  const names=[...(scope.main?["main"]:[]),...(scope.all?["all"]:[]),...scope.names];
  return names.map(name=>scope.presets[name]?`${name}=${scope.presets[name]}`:name).join(",")||"main";
}
export type ModelRule = {pattern:string;preset:RulePreset};
export function parseModelRules(text:unknown):ModelRule[]|{error:string} {
  if(typeof text!=="string")return {error:"Use comma-separated pattern=preset rules."};
  const rules:ModelRule[]=[];
  for(const token of text.split(",").map(part=>part.trim().toLowerCase()).filter(Boolean)){
    const [pattern,preset,...rest]=token.split("=").map(part=>part.trim());
    if(rest.length||preset===undefined||!pattern)return {error:`Invalid model rule "${token}"; use pattern=preset.`};
    if(!/^[a-z0-9._:@/*+-]+$/.test(pattern))return {error:`Invalid model pattern "${pattern}"; use letters, digits, . _ : @ / + - and *.`};
    if(!isRulePreset(preset))return {error:`Unknown preset "${preset}" for ${pattern}; use one of ${RULE_PRESETS.join(", ")}.`};
    rules.push({pattern,preset});
  }
  return rules;
}
// A pattern matches the whole provider/model key or the model id alone.
export function matchModelRule(rules:readonly ModelRule[],model:string|null|undefined):ModelRule|undefined {
  if(!model)return undefined;
  const key=model.toLowerCase(),id=key.slice(key.indexOf("/")+1);
  return rules.find(rule=>{
    const re=new RegExp(`^${rule.pattern.split("*").map(part=>part.replace(/[.+?^${}()|[\]\\]/g,"\\$&")).join(".*")}$`);
    return re.test(key)||re.test(id);
  });
}
export function agentInScope(scope:AgentScope,agent:{kind?:string;name?:string}|null|undefined):boolean {
  if(!scope||typeof scope!=="object"||"error" in scope)return false;
  if(!agent)return false;
  if(agent.kind==="main")return scope.main;
  if(agent.kind!=="sub")return false;
  const name=typeof agent.name==="string"?agent.name.trim().toLowerCase():"";
  if(!name||name==="advisor")return false;
  return scope.all||scope.names.includes(name);
}
// The preset a session runs: stock outside the agent scope; otherwise the first
// matching model rule, then the agent's own preset (a subagent falls back to
// all=), then the global preset. "inherit" keeps the saved profile.
export type PresetTarget = {preset:RulePreset|"inherit";source:"session"|"scope"|"model"|"agent"|"global"};
export function sessionPreset(scope:AgentScope,rules:readonly ModelRule[],agent:{kind?:string;name?:string}|null|undefined,model:string|null|undefined,global:unknown):PresetTarget {
  if(!agentInScope(scope,agent))return {preset:"stock",source:"scope"};
  const rule=matchModelRule(rules,model);
  if(rule)return {preset:rule.preset,source:"model"};
  const name=agent?.kind==="main"?"main":typeof agent?.name==="string"?agent.name.trim().toLowerCase():"";
  const own=scope.presets[name]??(agent?.kind==="sub"?scope.presets.all:undefined);
  if(own)return {preset:own,source:"agent"};
  return {preset:typeof global==="string"&&isRulePreset(global)?global:"inherit",source:"global"};
}
// Text settings carry their own grammar; null means valid.
export function nativeTextError(key:NativeSettingKey,text:string):string|null {
  const parsed=key==="models"?parseModelRules(text):parseAgentScope(text);
  return "error" in parsed?parsed.error:null;
}
function nativeSettingValueValid(key:NativeSettingKey,field:NativeSettingField,v:unknown):boolean {
  if(field.type==="enum")return typeof v==="string"&&(field.values as readonly string[]).includes(v);
  if(field.type==="boolean")return typeof v==="boolean";
  if(field.type==="string")return typeof v==="string"&&nativeTextError(key,v)===null;
  return typeof v==="number"&&Number.isInteger(v)&&v>=field.min&&v<=field.max;
}
export function validateNativePreferences(value:unknown):SettingsSnapshot {
  if(!value||typeof value!=="object"||Array.isArray(value))return {status:"invalid",preferences:{},ignored:[],reason:"Native reader did not return a settings object."};
  const preferences:NativePreferences={},ignored:string[]=[];
  for(const key of Object.keys(SETTINGS_SCHEMA) as (keyof typeof SETTINGS_SCHEMA)[]) {
    if(!Object.prototype.hasOwnProperty.call(value,key))continue;
    const field=SETTINGS_SCHEMA[key],v=(value as Record<string,unknown>)[key];
    const ok=nativeSettingValueValid(key,field,v);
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
async function writeThroughNativeCli(cwd:string,key:NativeSettingKey,value:NativeSettingValue):Promise<void> {
  // Same verified-executable and profile-scope rules as the read fallback.
  const direct=/^omp(?:\.exe)?$/i.test(basename(process.execPath));
  if(!direct&&process.env.OMP_FREEHAND_NATIVE_CLI!=="1")throw new Error("No verified native executable");
  if(process.argv.some(a=>a==="--profile"||a.startsWith("--profile=")))throw new Error("Explicit profile scope cannot be guaranteed");
  const executable=direct?process.execPath:"omp";
  const pending=Promise.withResolvers<void>();
  execFile(executable,["plugin","config","set",PLUGIN_NAME,key,String(value)],{cwd,timeout:5000,maxBuffer:256*1024,windowsHide:true,encoding:"utf8",shell:false},(error)=>error?pending.reject(error):pending.resolve());
  await pending.promise;
}
// OMP's plugin settings API (extensibility/plugins), supplied by the plugin entry
// through static imports that OMP maps to its live modules.
export type PluginSettingsApi = {
  getPluginSettings?: (name:string,cwd:string)=>Promise<unknown>;
  PluginManager?: new (cwd:string)=>{setPluginSetting(name:string,key:string,value:unknown):Promise<unknown>};
};
export async function readNativeSettings(cwd:string,enabled:boolean,reader?: (name:string,cwd:string)=>Promise<unknown>,api?:PluginSettingsApi):Promise<SettingsSnapshot> {
  if(!enabled)return {status:"standalone",preferences:{},ignored:[]};
  if(typeof cwd!=="string"||!cwd)return {status:"unavailable",preferences:{},ignored:[],reason:"No native project scope."};
  if(reader){try{return {...validateNativePreferences(await reader(PLUGIN_NAME,cwd)),transport:"injected"};}catch{return {status:"unavailable",preferences:{},ignored:[],reason:"Native settings reader failed."};}}
  try {
    if(typeof api?.getPluginSettings!=="function")throw new Error("Native reader not provided");
    return {...validateNativePreferences(await api.getPluginSettings(PLUGIN_NAME,cwd)),transport:"native-api"};
  } catch {
    try{return {...validateNativePreferences(await readThroughNativeCli(cwd)),transport:"native-cli"};}
    catch{return {status:"unavailable",preferences:{},ignored:[],reason:"Native plugin settings API and verified CLI fallback unavailable. Legacy profile remains authoritative; no lockfile fallback or writes."};}
  }
}
// PluginManager.setPluginSetting writes the user plugin runtime config; reads
// still merge project plugin overrides above it.
export async function writeNativeSetting(cwd:string,key:NativeSettingKey,value:NativeSettingValue,writer?:NativeSettingWriter,api?:PluginSettingsApi):Promise<void> {
  if(typeof key!=="string"||!Object.prototype.hasOwnProperty.call(SETTINGS_SCHEMA,key))throw new Error(`Unknown native setting: ${String(key)}`);
  const field=SETTINGS_SCHEMA[key];
  if(!nativeSettingValueValid(key,field,value))throw new Error(`Invalid value for native setting ${key}.`);
  if(typeof cwd!=="string"||!cwd)throw new Error("No native project scope.");
  if(writer!==undefined){
    if(typeof writer!=="function")throw new Error("Invalid native settings writer.");
    await writer(PLUGIN_NAME,cwd,key,value);
    return;
  }
  const Manager=api?.PluginManager;
  if(typeof Manager==="function"&&typeof Manager.prototype?.setPluginSetting==="function"){
    await new Manager(cwd).setPluginSetting(PLUGIN_NAME,key,value);
    return;
  }
  await writeThroughNativeCli(cwd,key,value);
}
export type UiPreferences = {telemetryInterval:number;statusIndicator:boolean;quietStartup:boolean;promptCache:boolean;uiTelemetry:boolean;adaptiveTelemetry:boolean;pressureThreshold:number}&ResolvedModeSettings;
export function effectiveUi(p:NativePreferences):UiPreferences{return {telemetryInterval:typeof p.telemetryInterval==="number"?p.telemetryInterval:8,statusIndicator:p.statusIndicator!==false,quietStartup:p.quietStartup!==false,promptCache:p.promptCache!==false,uiTelemetry:p.telemetry==="ui",adaptiveTelemetry:p.telemetry==="adaptive",pressureThreshold:typeof p.pressureThreshold==="number"?p.pressureThreshold:60,...resolveModeSettings(p)};}
export function loadMode(p:NativePreferences,env=process.env.OMP_FREEHAND_DISCOVERABLE):"essential"|"discoverable" {return env==="1"?"discoverable":env==="0"?"essential":p.discovery==="discoverable"?"discoverable":"essential";}
// The selected legacy row is already exact-model matched by the original V36 runtime.
// Native preferences cannot resurrect an unmatched model or create authorization.
export function mergePreferences<T extends {version:1;profile:string;promptMode:string;skillMode:string;memoryMode:string;autoTelemetry:boolean;effortGrant:unknown;customTools?:string[];promptProjectContext?:boolean;cues?:CueMode;meter?:boolean;contextAccess?:ContextAccess;transcriptScope?:TranscriptScope;compactionMode?:CompactionMode;compactionReserve?:number;reminders?:RemindersMode;ttsr?:TtsrMode;intentTracing?:IntentTracingMode;bashOutput?:BashOutputMode;autoPrune?:AutoPruneMode;meterStyle?:MeterStyle;editTiming?:EditTiming}>(base:T|null|undefined,unmatched:boolean,p:NativePreferences):T|null|undefined {
  if(unmatched)return undefined;
  const overrideKeys=["preset","promptMode","toolProfile","skillMode","memoryMode","telemetry","cues","contextAccess","transcriptScope","compaction","compactionReserve","promptProjectContext","reminders","ttsr","intentTracing","bashOutput","autoPrune","meterStyle","editTiming"] as const;
  const hasOverride=overrideKeys.some(k=>{const v=p[k];return v!==undefined&&v!=="inherit";});
  if(!hasOverride)return base;
  const original=base??({version:1,profile:"context",promptMode:"normal",skillMode:"full",memoryMode:"lean",autoTelemetry:false,effortGrant:null} as T);
  const preset=typeof p.preset==="string"&&Object.prototype.hasOwnProperty.call(PRESETS,p.preset)?PRESETS[p.preset as keyof typeof PRESETS]:null;
  const out:{profile:string;promptMode:string;skillMode:string;memoryMode:string;autoTelemetry:boolean;effortGrant:unknown;[key:string]:unknown}={...original,...preset};
  if(p.promptMode&&p.promptMode!=="inherit")out.promptMode=String(p.promptMode);
  if(p.toolProfile&&p.toolProfile!=="inherit")out.profile=p.toolProfile==="native"?"context":String(p.toolProfile);
  if(p.skillMode&&p.skillMode!=="inherit")out.skillMode=String(p.skillMode);
  if(p.memoryMode&&p.memoryMode!=="inherit")out.memoryMode=String(p.memoryMode);
  if(p.telemetry&&p.telemetry!=="inherit"){
    out.telemetry=p.telemetry;
    out.autoTelemetry=p.telemetry==="auto"||p.telemetry==="meter";
    out.meter=p.telemetry==="meter";
  }
  if(p.cues==="on"||p.cues==="off")out.cues=p.cues;
  if(p.contextAccess==="tool"||p.contextAccess==="file"||p.contextAccess==="both")out.contextAccess=p.contextAccess;
  if(p.transcriptScope==="safe"||p.transcriptScope==="full")out.transcriptScope=p.transcriptScope;
  if(p.compaction==="native"||p.compaction==="last-resort"||p.compaction==="freehand")out.compactionMode=p.compaction;
  if(typeof p.promptProjectContext==="boolean")out.promptProjectContext=p.promptProjectContext;
  if(p.reminders==="native"||p.reminders==="off")out.reminders=p.reminders;
  if(p.ttsr==="native"||p.ttsr==="off")out.ttsr=p.ttsr;
  if(p.intentTracing==="native"||p.intentTracing==="off")out.intentTracing=p.intentTracing;
  if(p.bashOutput==="native"||p.bashOutput==="raw")out.bashOutput=p.bashOutput;
  if(p.autoPrune==="native"||p.autoPrune==="off")out.autoPrune=p.autoPrune;
  if(p.meterStyle==="freehand"||p.meterStyle==="percent")out.meterStyle=p.meterStyle;
  if(p.editTiming==="immediate"||p.editTiming==="cache-aware")out.editTiming=p.editTiming;
  if(p.preset==="off"||p.toolProfile==="off"||base?.profile==="off")out.profile="off";
  if(out.profile==="off")out.effortGrant=null;
  // Never widen a legacy restricted selection from project-influenced settings;
  // widening requires an explicit user slash command. Native settings can narrow.
  if(base?.profile==="custom"||base?.profile==="bash"||base?.profile==="hybrid"){
    if(out.profile!=="off"&&out.profile!==base.profile)out.profile=base.profile;
  }
  return out as T;
}
