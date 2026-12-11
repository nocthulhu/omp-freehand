import {execFile} from "node:child_process";
import {SETTING_DOCS, schemaDescription} from "./setting-docs.ts";
// Native plugin configuration. OMP owns reading/merging/writing its settings.
// This adapter only consumes allowlisted preference fields. Neither project settings
// nor a preset can create an effort grant, an assistant grant, or a dynamic tool grant.
export const PLUGIN_NAME = "omp-freehand";
export const VERSION = "0.40.1";
// Presets a session can resolve to. stock means Freehand stays out of that
// session entirely (stock OMP prompt, tools, and settings).
// Stable command IDs, in order from fewer harness instructions to full OMP.
export const ACTIVE_PRESET_BASES = ["unchained","freehand","freehand-core","freehand-omp","raw","autonomous","headless","lite","worker","balanced","guided","native"] as const;
export type PresetBase = typeof ACTIVE_PRESET_BASES[number];
export const PRESET_SPECTRUM = [...ACTIVE_PRESET_BASES,"stock"] as const;
export const RULE_PRESETS = [...PRESET_SPECTRUM,"off"] as const;
export type RulePreset = typeof RULE_PRESETS[number];
// Preset names saved by older configurations, migrated when read. Routing and
// session references keep the legacy name until resolution, where the migrated
// base and overrides are applied; settings that store a full definition (the
// global preset's sibling fields, custom presets, model/role configs) carry
// the overrides explicitly.
export const LEGACY_PRESET_MIGRATIONS = {
  hybrid:{base:"freehand-core",overrides:{memoryMode:"native"}},
  economy:{base:"freehand-omp",overrides:{}},
} as const;
export type LegacyPreset = keyof typeof LEGACY_PRESET_MIGRATIONS;
export const isLegacyPreset=(v:string):v is LegacyPreset=>Object.prototype.hasOwnProperty.call(LEGACY_PRESET_MIGRATIONS,v);
export function migratedPresetName(name:string):string {
  return isLegacyPreset(name)?LEGACY_PRESET_MIGRATIONS[name].base:name;
}
function presetBundle(name:unknown):Record<string,unknown>|null {
  if(typeof name!=="string")return null;
  if(Object.prototype.hasOwnProperty.call(PRESETS,name))return PRESETS[name as keyof typeof PRESETS] as Record<string,unknown>;
  if(isLegacyPreset(name)){const migration=LEGACY_PRESET_MIGRATIONS[name];return {...PRESETS[migration.base],...migration.overrides};}
  return null;
}
export const SETTINGS_SCHEMA = {
  preset:{type:"enum",values:["inherit",...RULE_PRESETS],default:"inherit",description:schemaDescription("preset")},
  promptMode:{type:"enum",values:["inherit","normal","minimal","freehand","descriptive","raw"],default:"inherit",description:schemaDescription("promptMode")},
  promptProjectContext:{type:"boolean",default:true,description:schemaDescription("promptProjectContext")},
  targetConfigs:{type:"string",default:"",description:schemaDescription("targetConfigs")},
  customPresets:{type:"string",default:"",description:schemaDescription("customPresets")},
  toolProfile:{type:"enum",values:["inherit","native","hybrid","bash","off"],default:"inherit",description:schemaDescription("toolProfile")},
  agents:{type:"string",default:"main",description:schemaDescription("agents")},
  models:{type:"string",default:"",description:schemaDescription("models")},
  skillMode:{type:"enum",values:["inherit","catalog","full","off"],default:"inherit",description:schemaDescription("skillMode")},
  memoryMode:{type:"enum",values:["inherit","native","lean"],default:"inherit",description:schemaDescription("memoryMode")},
  cues:{type:"enum",values:["inherit","on","off"],default:"inherit",description:schemaDescription("cues")},
  reminders:{type:"enum",values:["inherit","native","off"],default:"inherit",description:schemaDescription("reminders")},
  progressUpdates:{type:"enum",values:["inherit","on","off"],default:"inherit",description:schemaDescription("progressUpdates")},
  progressSilentTurns:{type:"number",min:1,max:128,step:1,default:5,description:schemaDescription("progressSilentTurns")},
  progressSilentSeconds:{type:"number",min:1,max:600,step:1,default:60,description:schemaDescription("progressSilentSeconds")},
  progressMaxReminders:{type:"number",min:1,max:10,step:1,default:3,description:schemaDescription("progressMaxReminders")},
  contextReminders:{type:"enum",values:["inherit","off","adaptive","periodic"],default:"inherit",description:schemaDescription("contextReminders")},
  contextReminderInterval:{type:"number",min:1,max:128,step:1,default:16,description:schemaDescription("contextReminderInterval")},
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
export type ProgressUpdatesMode = "on"|"off";
export type ContextRemindersMode = "off"|"adaptive"|"periodic";
export type ResolvedReminderSettings = {progressUpdates:ProgressUpdatesMode;progressSilentTurns:number;progressSilentSeconds:number;progressMaxReminders:number;contextReminders:ContextRemindersMode;contextReminderInterval:number};
export type MeterStyle = "freehand"|"percent";
export type EditTiming = "immediate"|"cache-aware";
export type ResolvedModeSettings = {cues:CueMode;meter:boolean;meterStyle:MeterStyle;editTiming:EditTiming;contextAccess:ContextAccess;transcriptScope:TranscriptScope;compactionMode:CompactionMode;compactionReserve:number;promptProjectContext:boolean;reminders:RemindersMode;ttsr:TtsrMode;intentTracing:IntentTracingMode;bashOutput:BashOutputMode;autoPrune:AutoPruneMode};
// Structural base for per-model/profile defaults. Missing or "inherit" native
export type ModeSettingsBase = Partial<ResolvedModeSettings>&{telemetry?:string;compaction?:"native"|"last-resort"|"freehand"};
export function resolveModeSettings(p:NativePreferences,base?:ModeSettingsBase|null):ResolvedModeSettings {
  const preset=presetBundle(p.preset);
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
// Freehand's own progress/context reminders, resolved separately from mode
// settings and from OMP's native Todo reminders. Callers pass preferences
// already resolved by resolvedPresetPreferences, so custom presets arrive
// expanded as their base preset plus explicit overrides. Explicit valid
// values win, then the built-in preset bundle, then Off (enums) or the
// schema default (numbers, bounded by the schema). Full OMP (stock) and
// Off presets stay silent even when a value is saved.
export function resolveReminderSettings(p:NativePreferences):ResolvedReminderSettings {
  const preset=presetBundle(p.preset) as Partial<ResolvedReminderSettings>|null;
  const silent=p.preset==="stock"||p.preset==="off";
  const progressUpdates:ProgressUpdatesMode=silent||p.progressUpdates==="off"||(p.progressUpdates!=="on"&&preset?.progressUpdates!=="on")?"off":"on";
  const contextReminders:ContextRemindersMode=silent?"off":p.contextReminders==="adaptive"||p.contextReminders==="periodic"||p.contextReminders==="off"?p.contextReminders:preset?.contextReminders==="adaptive"||preset?.contextReminders==="periodic"||preset?.contextReminders==="off"?preset.contextReminders:"off";
  const numberValue=(key:"progressSilentTurns"|"progressSilentSeconds"|"progressMaxReminders"|"contextReminderInterval"):number=>{
    const field=SETTINGS_SCHEMA[key];
    const valid=(v:unknown):v is number=>typeof v==="number"&&Number.isInteger(v)&&v>=field.min&&v<=field.max;
    return valid(p[key])?p[key]:valid(preset?.[key])?preset[key] as number:field.default;
  };
  return {progressUpdates,progressSilentTurns:numberValue("progressSilentTurns"),progressSilentSeconds:numberValue("progressSilentSeconds"),progressMaxReminders:numberValue("progressMaxReminders"),contextReminders,contextReminderInterval:numberValue("contextReminderInterval")};
}
export const DEFAULT_UI = {telemetryInterval:8,statusIndicator:true,quietStartup:true,promptCache:true,uiTelemetry:false,adaptiveTelemetry:false,pressureThreshold:60,cues:"on" as CueMode,meter:false,meterStyle:"percent" as MeterStyle,editTiming:"immediate" as EditTiming,contextAccess:"tool" as ContextAccess,transcriptScope:"safe" as TranscriptScope,compactionMode:"native" as CompactionMode,compactionReserve:95,promptProjectContext:true,reminders:"native" as RemindersMode,ttsr:"native" as TtsrMode,intentTracing:"native" as IntentTracingMode,bashOutput:"native" as BashOutputMode,autoPrune:"native" as AutoPruneMode} as const;
// Common settings for the descriptive-prompt rungs. Changing a rung is not
// permission escalation: each tool profile can only retain OMP's selection.
const PURE_FREEHAND = {profile:"bash",promptMode:"descriptive",skillMode:"catalog",memoryMode:"lean",autoTelemetry:true,telemetry:"meter",meter:true,cues:"off",contextAccess:"file",transcriptScope:"safe",compaction:"freehand",compactionMode:"freehand",compactionReserve:95,promptProjectContext:true,reminders:"off",ttsr:"off",intentTracing:"off",bashOutput:"raw",autoPrune:"native",meterStyle:"freehand",editTiming:"immediate",progressUpdates:"on",contextReminders:"adaptive"} as const;
export const PRESETS = {
  native:{profile:"context",promptMode:"normal",skillMode:"full",memoryMode:"native",autoTelemetry:false,telemetry:"ui",progressUpdates:"off",contextReminders:"adaptive"},
  balanced:{profile:"context",promptMode:"minimal",skillMode:"catalog",memoryMode:"native",autoTelemetry:true,editTiming:"cache-aware",progressUpdates:"on",contextReminders:"adaptive"},
  autonomous:{profile:"context",promptMode:"freehand",skillMode:"catalog",memoryMode:"native",autoTelemetry:false,telemetry:"adaptive",editTiming:"cache-aware",progressUpdates:"off",contextReminders:"periodic"},
  raw:{profile:"context",promptMode:"raw",skillMode:"catalog",memoryMode:"native",autoTelemetry:true,cues:"off",reminders:"off",compaction:"last-resort",compactionMode:"last-resort",progressUpdates:"off",contextReminders:"adaptive"},
  off:{profile:"off",promptMode:"normal",skillMode:"full",memoryMode:"native",autoTelemetry:false,progressUpdates:"off",contextReminders:"off"},
  unchained:{...PURE_FREEHAND,skillMode:"off",transcriptScope:"full",autoPrune:"off",progressUpdates:"off",contextReminders:"off"},
  freehand:PURE_FREEHAND,
  "freehand-core":{...PURE_FREEHAND,profile:"hybrid",contextAccess:"both"},
  "freehand-omp":{...PURE_FREEHAND,profile:"context",contextAccess:"both",memoryMode:"native",compaction:"native",compactionMode:"native",reminders:"native",ttsr:"native",intentTracing:"native",bashOutput:"native",editTiming:"cache-aware"},
  headless:{profile:"context",promptMode:"freehand",skillMode:"catalog",memoryMode:"native",autoTelemetry:false,cues:"off",contextAccess:"tool",compaction:"native",compactionMode:"native",editTiming:"cache-aware",progressUpdates:"off",contextReminders:"adaptive"},
  lite:{profile:"hybrid",promptMode:"minimal",skillMode:"off",memoryMode:"lean",autoTelemetry:false,cues:"off",contextAccess:"tool",compaction:"native",compactionMode:"native",reminders:"native",ttsr:"native",progressUpdates:"off",contextReminders:"periodic",contextReminderInterval:8},
  worker:{profile:"context",promptMode:"minimal",skillMode:"catalog",memoryMode:"lean",autoTelemetry:false,cues:"off",contextAccess:"tool",compaction:"native",compactionMode:"native",progressUpdates:"off",contextReminders:"off"},
  guided:{profile:"context",promptMode:"normal",skillMode:"full",memoryMode:"native",autoTelemetry:false,telemetry:"adaptive",contextAccess:"tool",cues:"on",progressUpdates:"on",contextReminders:"adaptive"},
} as const;
type NativeSettingField = (typeof SETTINGS_SCHEMA)[NativeSettingKey];
export type CustomPresetDefinition = {base:RulePreset;overrides:NativePreferences};
export type CustomPresetMap = ReadonlyMap<string,CustomPresetDefinition>;
export type AgentScope = {main:boolean;all:boolean;names:string[];presets:Record<string,string>};
const isRulePreset=(v:string):v is RulePreset=>(RULE_PRESETS as readonly string[]).includes(v);
const CUSTOM_PRESET_NAME=/^(?=.*[a-z0-9])[a-z0-9_-]{1,64}$/;
const RESERVED_CUSTOM_PRESET_NAMES=[...RULE_PRESETS,...Object.keys(LEGACY_PRESET_MIGRATIONS),"inherit","auto"];
const CUSTOM_PRESET_FORBIDDEN_KEYS=new Set(["preset","agents","models","custompresets","myconfig","targetconfigs","discovery"]);
const hasOwn=(value:object,key:string)=>Object.prototype.hasOwnProperty.call(value,key);
function knownPreset(value:string,custom?:CustomPresetMap):boolean {
  return isRulePreset(value)||isLegacyPreset(value)||!!custom?.has(value);
}
function presetNames(custom?:CustomPresetMap):string[] {
  return [...RULE_PRESETS,...[...(custom?.keys()??[])].filter(name=>!isRulePreset(name))];
}
export function parseCustomPresets(text:unknown):Map<string,CustomPresetDefinition>|{error:string} {
  if(typeof text!=="string")return {error:"Use semicolon-separated name=base+setting:value custom presets."};
  const presets=new Map<string,CustomPresetDefinition>();
  for(const rawEntry of text.split(";")){
    const entry=rawEntry.trim();
    if(!entry)continue;
    const equals=entry.indexOf("=");
    if(equals<1||entry.indexOf("=",equals+1)!==-1)return {error:`Invalid custom preset "${entry}"; use name=base+setting:value.`};
    const name=entry.slice(0,equals).trim().toLowerCase();
    if(!CUSTOM_PRESET_NAME.test(name))return {error:`Invalid custom preset name "${name}"; use 1-64 lowercase letters, digits, _ or - with at least one letter or digit.`};
    if(RESERVED_CUSTOM_PRESET_NAMES.includes(name))return {error:`Custom preset name "${name}" is reserved.`};
    if(presets.has(name))return {error:`Custom preset "${name}" is defined more than once.`};
    const pieces=entry.slice(equals+1).split("+").map(part=>part.trim());
    if(!pieces.length||pieces.some(part=>!part))return {error:`Invalid custom preset "${name}"; use a built-in base followed by setting:value overrides.`};
    let base=pieces.shift()!.toLowerCase();
    const migration=isLegacyPreset(base)?LEGACY_PRESET_MIGRATIONS[base]:undefined;
    if(migration)base=migration.base;
    if(!(ACTIVE_PRESET_BASES as readonly string[]).includes(base))return {error:`Invalid base preset "${base}" for ${name}; use an active built-in preset (${ACTIVE_PRESET_BASES.join(", ")}). Custom presets cannot be nested.`};
    const overrides:NativePreferences={};
    const seen=new Set<string>();
    for(const piece of pieces){
      const colon=piece.indexOf(":");
      if(colon<1||colon===piece.length-1)return {error:`Invalid override "${piece}" for ${name}; use setting:value.`};
      const rawKey=piece.slice(0,colon).trim();
      if(CUSTOM_PRESET_FORBIDDEN_KEYS.has(rawKey.toLowerCase()))return {error:`Custom presets cannot override routing or tool-discovery setting "${rawKey}".`};
      const key=(Object.keys(SETTINGS_SCHEMA) as NativeSettingKey[]).find(candidate=>candidate.toLowerCase()===rawKey.toLowerCase());
      if(!key)return {error:`Unknown custom preset setting "${rawKey}".`};
      if(seen.has(key))return {error:`Custom preset "${name}" sets ${key} more than once.`};
      seen.add(key);
      const rawValue=piece.slice(colon+1).trim();
      const field=SETTINGS_SCHEMA[key];
      let value:NativeSettingValue;
      if(field.type==="enum")value=rawValue.toLowerCase();
      else if(field.type==="boolean"){
        const normalized=rawValue.toLowerCase();
        if(normalized!=="true"&&normalized!=="false")return {error:`Invalid value "${rawValue}" for custom preset setting ${key}.`};
        value=normalized==="true";
      }else if(field.type==="number"){
        if(!/^-?\d+(?:\.\d+)?$/.test(rawValue))return {error:`Invalid value "${rawValue}" for custom preset setting ${key}.`};
        value=Number(rawValue);
      }else value=rawValue;
      if(!nativeSettingValueValid(key,field,value))return {error:`Invalid value "${rawValue}" for custom preset setting ${key}.`};
      overrides[key]=value;
    }
    if(migration)for(const [key,value] of Object.entries(migration.overrides))if(!(key in overrides))overrides[key as NativeSettingKey]=value;
    presets.set(name,{base:base as RulePreset,overrides});
  }
  return presets;
}
// ---- Preset manager helpers: everything the UI writes goes back through
// parseCustomPresets, so the manager can never save a definition the parser rejects.
export const PRESET_OVERRIDE_KEYS=(Object.keys(SETTINGS_SCHEMA) as NativeSettingKey[]).filter(key=>!CUSTOM_PRESET_FORBIDDEN_KEYS.has(key.toLowerCase()));
export function customPresetNameError(name:string,existing:Iterable<string>=[]):string|null {
  if(!CUSTOM_PRESET_NAME.test(name))return "Use 1-64 lowercase letters, digits, _ or -, with at least one letter or digit.";
  if(RESERVED_CUSTOM_PRESET_NAMES.includes(name))return `"${name}" is a built-in name; choose another.`;
  for(const taken of existing)if(taken===name)return `A preset named "${name}" already exists.`;
  return null;
}
// A config document is one custom preset's body without its name: base+setting:value.
export function parseConfigSpec(text:unknown):CustomPresetDefinition|undefined {
  if(typeof text!=="string"||!text||text.includes(";"))return undefined;
  const parsed=parseCustomPresets(`config=${text}`);
  return "error" in parsed?undefined:parsed.get("config");
}
export function formatConfigSpec(definition:CustomPresetDefinition):string {
  return formatCustomPresets(new Map([["config",definition]])).slice("config=".length);
}
// The starting draft for a new exact config: the global preset when it is an active built-in,
// otherwise native. Global explicit fields are not copied in, because an exact config is a
// complete definition.
export function targetDefaultDraft(prefs:NativePreferences):CustomPresetDefinition {
  const migrated=typeof prefs.preset==="string"?migratedPresetName(prefs.preset):undefined;
  const base=migrated!==undefined&&(ACTIVE_PRESET_BASES as readonly unknown[]).includes(migrated)?migrated as PresetBase:"native";
  return {base,overrides:{}};
}
// True when a global feature field is saved explicitly; it applies unless an exact config replaces it.
export function hasExplicitGlobalSettings(prefs:NativePreferences):boolean {
  return PRESET_OVERRIDE_KEYS.some(key=>prefs[key]!==undefined&&prefs[key]!=="inherit");
}
/** Serialize presets back to the customPresets setting text, overrides in settings order. */
export function formatCustomPresets(presets:CustomPresetMap):string {
  return [...presets].map(([name,{base,overrides}])=>{
    const parts=PRESET_OVERRIDE_KEYS.filter(key=>overrides[key]!==undefined).map(key=>`${key}:${String(overrides[key])}`);
    return [`${name}=${base}`,...parts].join("+");
  }).join(";");
}
/** Where saved settings select a preset by name: default preset, agent rules and model rules. */
export function presetReferences(prefs:NativePreferences,name:string,activeSessionPins?:ReadonlyMap<string,string>|Iterable<string>):string[] {
  const out:string[]=[];
  const custom=customPresetsFromPreferences(prefs);
  if(prefs.preset===name)out.push("Default preset");
  const scope=parseAgentScope(typeof prefs.agents==="string"&&prefs.agents?prefs.agents:"main",custom);
  if(!("error" in scope))for(const [agent,preset] of Object.entries(scope.presets))if(preset===name)out.push(`Agents rule ${agent}=${name}`);
  const rules=parseModelRules(typeof prefs.models==="string"?prefs.models:"",custom);
  if(!("error" in rules))for(const rule of rules)if(rule.preset===name)out.push(`Models rule ${rule.pattern}=${name}`);
  if(activeSessionPins){
    let count=0;
    const pins=activeSessionPins instanceof Map?activeSessionPins.values():activeSessionPins;
    for(const preset of pins)if(preset===name)count++;
    if(count>0)out.push(`${count} active session${count===1?"":"s"} (/freehand preset)`);
  }
  return out;
}
/** Settings that must change so every reference to `from` names `to` instead. */
export function renamedPresetReferences(prefs:NativePreferences,from:string,to:string):Partial<Record<"preset"|"agents"|"models",string>> {
  const out:Partial<Record<"preset"|"agents"|"models",string>>={};
  const custom=customPresetsFromPreferences(prefs);
  if(prefs.preset===from)out.preset=to;
  if(typeof prefs.agents==="string"&&prefs.agents){
    const scope=parseAgentScope(prefs.agents,custom);
    if(!("error" in scope)&&Object.values(scope.presets).includes(from)){
      for(const [agent,preset] of Object.entries(scope.presets))if(preset===from)defineOwnPreset(scope.presets,agent,to);
      out.agents=formatAgentScope(scope);
    }
  }
  if(typeof prefs.models==="string"&&prefs.models){
    const rules=parseModelRules(prefs.models,custom);
    if(!("error" in rules)&&rules.some(rule=>rule.preset===from))out.models=rules.map(rule=>`${rule.pattern}=${rule.preset===from?to:rule.preset}`).join(",");
  }
  return out;
}
/** The Agents setting with the main session routed to `name`; other agent rules are kept. */
export function agentsWithMainPreset(prefs:NativePreferences,name:string):string|{error:string} {
  const scope=parseAgentScope(typeof prefs.agents==="string"&&prefs.agents?prefs.agents:"main",customPresetsFromPreferences(prefs));
  if("error" in scope)return scope;
  scope.main=true;
  defineOwnPreset(scope.presets,"main",name);
  return formatAgentScope(scope);
}
/** The value a set of saved preferences runs with for one setting, using the session's own resolvers. */
export function effectiveSettingValue(prefs:NativePreferences,key:NativeSettingKey):NativeSettingValue {
  if(key==="progressUpdates"||key==="progressSilentTurns"||key==="progressSilentSeconds"||key==="progressMaxReminders"||key==="contextReminders"||key==="contextReminderInterval")return resolveReminderSettings(prefs)[key];
  const explicit=prefs[key];
  if(explicit!==undefined&&explicit!=="inherit"&&!(key==="preset"))return explicit;
  const merged=mergePreferences(null,false,prefs)??{profile:"context",promptMode:"normal",skillMode:"full",memoryMode:"native",autoTelemetry:false};
  const mode=resolveModeSettings(prefs);
  const ui=effectiveUi(prefs);
  switch(key){
    case "toolProfile":return merged.profile==="context"?"native":merged.profile;
    case "promptMode":return merged.promptMode;
    case "skillMode":return merged.skillMode;
    case "memoryMode":return merged.memoryMode;
    case "telemetry":return mode.meter?"meter":ui.uiTelemetry?"ui":merged.autoTelemetry?"auto":ui.adaptiveTelemetry?"adaptive":"manual";
    case "compaction":return mode.compactionMode;
    case "cues":case "contextAccess":case "transcriptScope":case "compactionReserve":case "promptProjectContext":case "reminders":case "ttsr":case "intentTracing":case "bashOutput":case "autoPrune":case "meterStyle":case "editTiming":return mode[key];
    case "telemetryInterval":return mode.meter?1:ui.telemetryInterval;
    case "statusIndicator":case "quietStartup":case "promptCache":case "pressureThreshold":return ui[key];
    case "contextEditing":return "enabled";
    case "discovery":return loadMode(prefs,"");
    default:return explicit??SETTINGS_SCHEMA[key].default;
  }
}
/** The value a built-in base runs with for one setting. */
export function presetBaseValue(base:RulePreset,key:NativeSettingKey):NativeSettingValue {
  return effectiveSettingValue({preset:base},key);
}
// Settings that are a parameter of another choice: they do something only while that
// choice is in effect. Every other setting acts on its own in every combination.
export const SETTING_PARAMETERS:Partial<Record<NativeSettingKey,{owner:NativeSettingKey;when:(prefs:NativePreferences)=>boolean;needs:string}>>={
  telemetryInterval:{owner:"telemetry",when:p=>["auto","ui","meter"].includes(String(effectiveSettingValue(p,"telemetry"))),needs:"Telemetry is Auto, UI only, or Meter"},
  compactionReserve:{owner:"compaction",when:p=>effectiveSettingValue(p,"compaction")==="last-resort",needs:"Compaction is Last resort (FreeHand uses it only when the model's window is unknown)"},
  transcriptScope:{owner:"contextAccess",when:p=>effectiveSettingValue(p,"contextAccess")!=="tool",needs:"Context access is Transcript file or Both"},
  discovery:{owner:"contextAccess",when:p=>effectiveSettingValue(p,"contextAccess")!=="file",needs:"Context access is freehand_context or Both"},
  progressUpdates:{owner:"preset",when:p=>p.preset!=="stock"&&p.preset!=="off",needs:"Preset is not Full OMP or Off"},
  progressSilentTurns:{owner:"progressUpdates",when:p=>effectiveSettingValue(p,"progressUpdates")==="on",needs:"Progress updates are On"},
  progressSilentSeconds:{owner:"progressUpdates",when:p=>effectiveSettingValue(p,"progressUpdates")==="on",needs:"Progress updates are On"},
  progressMaxReminders:{owner:"progressUpdates",when:p=>effectiveSettingValue(p,"progressUpdates")==="on",needs:"Progress updates are On"},
  contextReminders:{owner:"preset",when:p=>p.preset!=="stock"&&p.preset!=="off",needs:"Preset is not Full OMP or Off"},
  contextReminderInterval:{owner:"contextReminders",when:p=>effectiveSettingValue(p,"contextReminders")==="periodic",needs:"Context reminders are Periodic"},
};
/** Explicitly saved parameters that do nothing with these preferences, and what would make them apply. */
export function inactiveSettings(prefs:NativePreferences,keys:Iterable<NativeSettingKey>=Object.keys(prefs) as NativeSettingKey[]):{key:NativeSettingKey;needs:string}[] {
  const out:{key:NativeSettingKey;needs:string}[]=[];
  for(const key of keys){
    const parameter=SETTING_PARAMETERS[key];
    if(!parameter||prefs[key]===undefined||prefs[key]==="inherit")continue;
    if(!parameter.when(prefs))out.push({key,needs:parameter.needs});
  }
  return out;
}
function defineOwnPreset(presets:Record<string,string>,name:string,value:string):void {
  Object.defineProperty(presets,name,{value,enumerable:true,writable:true,configurable:true});
}
export function parseAgentScope(text:unknown,custom?:CustomPresetMap):AgentScope|{error:string} {
  if(typeof text!=="string")return {error:"Use a comma-separated list of main, all, or subagent names."};
  const tokens=text.split(",").map(token=>token.trim().toLowerCase()).filter(Boolean);
  if(!tokens.length)return {error:"Use at least one of main, all, or a subagent name."};
  const names:string[]=[],presets:Record<string,string>={};
  for(const token of tokens){
    const [rawName,rawPreset,...rest]=token.split("=").map(part=>part.trim());
    if(rest.length||!/^[a-z0-9_-]+$/.test(rawName))return {error:`Invalid agent token "${token}"; use lowercase letters, digits, _ or -, optionally followed by =preset.`};
    if(rawPreset!==undefined){
      if(!knownPreset(rawPreset,custom))return {error:`Unknown preset "${rawPreset}" for ${rawName}; use one of ${presetNames(custom).join(", ")}.`};
      if(hasOwn(presets,rawName)&&presets[rawName]!==rawPreset)return {error:`${rawName} has two presets.`};
      defineOwnPreset(presets,rawName,rawPreset);
    }
    if(!names.includes(rawName))names.push(rawName);
  }
  return {main:names.includes("main"),all:names.includes("all"),names:names.filter(name=>name!=="main"&&name!=="all"),presets};
}
export function formatAgentScope(scope:AgentScope):string {
  const names=[...(scope.main?["main"]:[]),...(scope.all?["all"]:[]),...scope.names];
  return names.map(name=>hasOwn(scope.presets,name)?`${name}=${scope.presets[name]}`:name).join(",")||"main";
}
export type ModelRule = {pattern:string;preset:string};
export function parseModelRules(text:unknown,custom?:CustomPresetMap):ModelRule[]|{error:string} {
  if(typeof text!=="string")return {error:"Use comma-separated pattern=preset rules."};
  const rules:ModelRule[]=[];
  for(const token of text.split(",").map(part=>part.trim().toLowerCase()).filter(Boolean)){
    const [pattern,preset,...rest]=token.split("=").map(part=>part.trim());
    if(rest.length||preset===undefined||!pattern)return {error:`Invalid model rule "${token}"; use pattern=preset.`};
    if(pattern.startsWith("@")?!/^@[a-z0-9_-]+$/.test(pattern):!/^[a-z0-9._:@/*+-]+$/.test(pattern))return {error:`Invalid model pattern "${pattern}"; use a model glob or @role selector.`};
    if(!knownPreset(preset,custom))return {error:`Unknown preset "${preset}" for ${pattern}; use one of ${presetNames(custom).join(", ")}.`};
    rules.push({pattern,preset});
  }
  return rules;
}
function safeGlobMatch(pattern:string,text:string):boolean {
  if(pattern.length>512||text.length>8192)return false;
  let p=0,t=0,lastStar=-1,retryAt=0;
  while(t<text.length){
    if(p<pattern.length&&pattern[p]===text[t]){p++;t++;continue;}
    if(p<pattern.length&&pattern[p]==="*"){lastStar=p++;retryAt=t;continue;}
    if(lastStar>=0){p=lastStar+1;t=++retryAt;continue;}
    return false;
  }
  while(p<pattern.length&&pattern[p]==="*")p++;
  return p===pattern.length;
}
function normalizeRole(value:string):string {
  return value.trim().toLowerCase().replace(/^@/,"");
}
function modelPatternMatches(pattern:string,model:string):boolean {
  const key=model.toLowerCase();
  const slash=key.indexOf("/");
  const id=key.slice(slash+1);
  return safeGlobMatch(pattern,key)||safeGlobMatch(pattern,id);
}
// A pattern matches the whole provider/model key or the model id alone.
export function matchModelRule(rules:readonly ModelRule[],model:string|null|undefined,roles?:readonly string[]):ModelRule|undefined {
  const roleSet=roles?new Set(roles.filter((role):role is string=>typeof role==="string").map(normalizeRole)):undefined;
  for(const rule of rules){
    if(rule.pattern.startsWith("@")){
      if(roleSet?.has(normalizeRole(rule.pattern)))return rule;
      continue;
    }
    if(model&&modelPatternMatches(rule.pattern,model))return rule;
  }
  return undefined;
}
export function agentInScope(scope:AgentScope,agent:{kind?:string;name?:string}|null|undefined):boolean {
  if(!scope||typeof scope!=="object"||"error" in scope)return false;
  if(!agent)return false;
  if(agent.kind==="main")return scope.main;
  if(agent.kind!=="sub")return false;
  const name=typeof agent.name==="string"?agent.name.trim().toLowerCase():"";
  if(!name)return false;
  return scope.names.includes(name)||(scope.all&&name!=="advisor");
}
// The preset a session runs: stock outside the agent scope; otherwise the first
// matching model rule, then the agent's own preset (a subagent falls back to
// all=), then the global preset. "inherit" keeps the saved profile.
export type ConfigTarget = {kind:"model"|"role";id:string};
export type TargetConfig = CustomPresetDefinition|"stock";
type TargetConfigs = {model:Map<string,TargetConfig>;role:Map<string,TargetConfig>};
// Role ids are stored lowercase without a leading @, so @Task and task name one target.
function normalizeConfigTarget(target:ConfigTarget):ConfigTarget {
  return target.kind==="role"?{kind:"role",id:normalizeRole(target.id)}:target;
}
export function validConfigTarget(target:ConfigTarget):boolean {
  const {kind,id}=normalizeConfigTarget(target);
  if(kind==="role")return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id);
  return kind==="model"&&id.length<=300&&/^[^/\s\x00-\x1f]+\/[^\s\x00-\x1f]+$/.test(id);
}
// Target configs are stored by value. No links to the preset library, and no glob matching
// in this layer. Legacy "agent" entries on disk are ignored rather than rejected.
let targetConfigCache:{text:string;configs:TargetConfigs|null}|undefined;
function parseTargetConfigs(text:unknown):TargetConfigs|null {
  if(typeof text!=="string"||text.length>64_000)return null;
  if(targetConfigCache?.text===text)return targetConfigCache.configs;
  const read=():TargetConfigs|null=>{
    const configs:TargetConfigs={model:new Map(),role:new Map()};
    if(!text)return configs;
    try {
      const raw=JSON.parse(text);
      if(!raw||typeof raw!=="object"||Array.isArray(raw))return null;
      for(const [kind,entries] of Object.entries(raw)){
        if(kind==="agent")continue;
        if((kind!=="model"&&kind!=="role")||!entries||typeof entries!=="object"||Array.isArray(entries))return null;
        for(const [id,value] of Object.entries(entries)){
          const target=normalizeConfigTarget({kind,id});
          // Two keys that normalize to one role (task and @Task) are a collision, not an overwrite.
          if(!validConfigTarget(target)||configs[target.kind].has(target.id))return null;
          const definition=value==="stock"?"stock":parseConfigSpec(value);
          if(!definition)return null;
          configs[target.kind].set(target.id,definition);
        }
      }
      return configs;
    } catch {return null;}
  };
  const configs=read();targetConfigCache={text,configs};return configs;
}
export function configuredTargetIds(prefs:NativePreferences,kind:ConfigTarget["kind"]):string[]{
  return [...(parseTargetConfigs(prefs.targetConfigs??"")?.[kind].keys()??[])];
}
export function getTargetConfig(prefs:NativePreferences,target:ConfigTarget):TargetConfig|undefined {
  const key=normalizeConfigTarget(target);
  return parseTargetConfigs(prefs.targetConfigs??"")?.[key.kind].get(key.id);
}
// Notes for the editor: which exact configs this target shares a model or role with, and what
// takes precedence. Model > Role; the two never merge.
export function targetShadowingNotes(prefs:NativePreferences,target:ConfigTarget,roleModels?:Readonly<Record<string,string>>):string[] {
  const notes:string[]=[];
  const key=normalizeConfigTarget(target);
  const models=configuredTargetIds(prefs,"model");
  const roles=configuredTargetIds(prefs,"role");
  const bindings=Object.entries(roleModels??{}).map(([role,model])=>({role:normalizeRole(role),model}));
  const list=(names:readonly string[])=>names.map(name=>`@${name}`).join(", ");
  if(key.kind==="model"){
    const shadowed=bindings.filter(binding=>binding.model===key.id&&roles.includes(binding.role)).map(binding=>binding.role);
    if(shadowed.length)notes.push(`Role config${shadowed.length===1?"":"s"} ${list(shadowed)} ${shadowed.length===1?"is":"are"} not used on this model: a model config outranks role configs (they do not merge).`);
    else if(roles.length)notes.push("Model configs outrank role configs: a session on this model uses this config even when a configured role also runs it (they do not merge).");
  }
  if(key.kind==="role"){
    const model=bindings.find(binding=>binding.role===key.id)?.model;
    if(model!==undefined){
      if(models.includes(model))notes.push(`The model config for ${model} outranks this role config on that model (they do not merge).`);
      const sharing=bindings.filter(binding=>binding.model===model&&binding.role!==key.id).map(binding=>binding.role);
      if(sharing.length&&sharing.some(role=>roles.includes(role)))notes.push(`Roles ${list(sharing)} also run ${model}. Where more than one of them has a config, the first configured role matched by a session wins (they do not merge).`);
      else if(sharing.length)notes.push(`Roles ${list(sharing)} also run ${model}, so this config applies to them too whenever that model runs.`);
    }
  }
  if(prefs.toolProfile==="off"){
    notes.push("Global toolProfile=off is active as a safety floor: non-stock presets and target configs cannot widen tools until toolProfile is changed.");
  }
  return notes;
}
export function withTargetConfig(prefs:NativePreferences,target:ConfigTarget,definition:TargetConfig|undefined):string {
  const configs=parseTargetConfigs(prefs.targetConfigs??"");
  const key=normalizeConfigTarget(target);
  if(!validConfigTarget(key)||!configs)throw new Error("Invalid saved model or role configs");
  const updated=new Map(configs[key.kind]);
  if(definition)updated.set(key.id,definition);else updated.delete(key.id);
  const pack=(rows:ReadonlyMap<string,TargetConfig>)=>Object.fromEntries([...rows].map(([id,def])=>[id,def==="stock"?def:formatConfigSpec(def)]));
  const text=JSON.stringify({model:pack(key.kind==="model"?updated:configs.model),role:pack(key.kind==="role"?updated:configs.role)});
  if(!parseTargetConfigs(text))throw new Error("Invalid or oversized model and role configs");
  return text;
}
export type PresetTarget = {preset:string;source:"session"|"scope"|"model"|"agent"|"global"|"model-config"|"role-config";rule?:string};
// Exact configs outrank routing rules. A model config beats every role config; among
// roles, the first configured one in matchedRoles wins. They never merge.
export function exactConfigTarget(prefs:NativePreferences,model:string|null,matchedRoles?:readonly string[]):PresetTarget|undefined {
  if(model){
    const config=getTargetConfig(prefs,{kind:"model",id:model});
    if(config)return {preset:config==="stock"?"stock":config.base,source:"model-config",rule:model};
  }
  for(const role of matchedRoles??[]){
    if(typeof role!=="string")continue;
    const id=normalizeRole(role);
    const config=getTargetConfig(prefs,{kind:"role",id});
    if(config)return {preset:config==="stock"?"stock":config.base,source:"role-config",rule:id};
  }
  return undefined;
}
export function configForTarget(prefs:NativePreferences,target:PresetTarget):TargetConfig|undefined {
  if(!target.rule)return undefined;
  if(target.source==="model-config")return getTargetConfig(prefs,{kind:"model",id:target.rule});
  if(target.source==="role-config")return getTargetConfig(prefs,{kind:"role",id:target.rule});
  return undefined;
}
// Two configs are the same when every override setting resolves to the same effective value.
function effectiveFingerprint(definition:CustomPresetDefinition):string {
  const settings:NativePreferences={...definition.overrides,preset:definition.base};
  return JSON.stringify(PRESET_OVERRIDE_KEYS.map(key=>effectiveSettingValue(settings,key)));
}
// The name a target's config shows as: inherit, Full OMP, a saved custom preset's exact name,
// or the built-in name with the number of overrides.
export function describeTargetPreset(prefs:NativePreferences,config:TargetConfig|undefined,compact=false):string {
  if(config===undefined)return "inherit";
  if(config==="stock")return "Full OMP";
  const fingerprint=effectiveFingerprint(config);
  for(const [name,definition] of customPresetsFromPreferences(prefs))if(effectiveFingerprint(definition)===fingerprint)return name;
  const base=compact?config.base:SETTING_DOCS.preset.choices[config.base]?.name??config.base;
  const count=Object.keys(config.overrides).length;
  return count===0?base:`${base} +${count}`;
}
export function sessionPreset(scope:AgentScope,rules:readonly ModelRule[],agent:{kind?:string;name?:string}|null|undefined,model:string|null|undefined,global:unknown,roles?:readonly string[]):PresetTarget {
  if(!agentInScope(scope,agent))return {preset:"stock",source:"scope"};
  const rule=matchModelRule(rules,model,roles);
  if(rule)return {preset:rule.preset,source:"model",rule:rule.pattern};
  const name=agent?.kind==="main"?"main":typeof agent?.name==="string"?agent.name.trim().toLowerCase():"";
  if(hasOwn(scope.presets,name))return {preset:scope.presets[name],source:"agent",rule:name};
  if(agent?.kind==="sub"&&hasOwn(scope.presets,"all"))return {preset:scope.presets.all,source:"agent",rule:"all"};
  return {preset:typeof global==="string"&&(isRulePreset(global)||isLegacyPreset(global))?global:"inherit",source:"global"};
}
function presetDefinition(name:string,prefs:NativePreferences):CustomPresetDefinition|undefined {
  if(isRulePreset(name))return {base:name,overrides:{}};
  if(isLegacyPreset(name)){const migration=LEGACY_PRESET_MIGRATIONS[name];return {base:migration.base,overrides:{...migration.overrides}};}
  const parsed=parseCustomPresets(typeof prefs.customPresets==="string"?prefs.customPresets:"");
  return "error" in parsed?undefined:parsed.get(name);
}
function presetPreferenceKeys(base:RulePreset,overrides:NativePreferences):Set<NativeSettingKey> {
  const specified=new Set<NativeSettingKey>();
  const bundle=presetBundle(base)??undefined;
  for(const key of Object.keys(bundle??{})){
    const mapped=key==="profile"?"toolProfile":key==="compactionMode"?"compaction":key==="autoTelemetry"?"telemetry":key;
    if(hasOwn(SETTINGS_SCHEMA,mapped))specified.add(mapped as NativeSettingKey);
  }
  for(const key of Object.keys(overrides))if(hasOwn(SETTINGS_SCHEMA,key))specified.add(key as NativeSettingKey);
  return specified;
}
// Specific routing choices take precedence over global fields they define;
// global target selection keeps the historic global-fields-over-preset order.
// An exact model or role config is a complete definition: it replaces the global
// feature fields rather than merging with them.
export function resolvedPresetPreferences(prefs:NativePreferences,target:PresetTarget):NativePreferences {
  const out:NativePreferences={...prefs};
  if(target.source==="model-config"||target.source==="role-config"){
    const scoped=configForTarget(prefs,target);
    if(scoped==="stock"){out.preset="stock";return out;}
    if(scoped){
      for(const key of PRESET_OVERRIDE_KEYS)delete out[key];
      out.preset=scoped.base;
      Object.assign(out,scoped.overrides);
      if(prefs.toolProfile==="off")out.toolProfile="off";
      return out;
    }
  }
  if(target.source==="global"){
    if(target.preset!=="inherit"&&(isRulePreset(target.preset)||isLegacyPreset(target.preset))){
      out.preset=migratedPresetName(target.preset);
      if(isLegacyPreset(target.preset))for(const [key,value] of Object.entries(LEGACY_PRESET_MIGRATIONS[target.preset].overrides)){const settingKey=key as NativeSettingKey;if(out[settingKey]===undefined||out[settingKey]==="inherit")out[settingKey]=value;}
    }
    return out;
  }
  const definition=presetDefinition(target.preset,prefs);
  if(!definition){out.preset=target.preset;return out;}
  const specified=presetPreferenceKeys(definition.base,definition.overrides);
  for(const key of specified)if(!(key==="toolProfile"&&prefs.toolProfile==="off"))delete out[key];
  out.preset=definition.base;
  Object.assign(out,definition.overrides);
  // An explicit global off remains an unconditional tool-profile kill switch.
  if(prefs.toolProfile==="off")out.toolProfile="off";
  return out;
}
function customPresetsFromPreferences(prefs?:NativePreferences):Map<string,CustomPresetDefinition> {
  const parsed=parseCustomPresets(typeof prefs?.customPresets==="string"?prefs.customPresets:"");
  return "error" in parsed?new Map():parsed;
}
export type RoutingInventory = {agents?:readonly string[];models?:readonly string[];roles?:readonly string[];roleModels?:Readonly<Record<string,string>>};
export function routingWarnings(prefs:NativePreferences,inventory?:RoutingInventory|null):string[] {
  const warnings:string[]=[];
  const custom=customPresetsFromPreferences(prefs);
  const agentInventory=inventory?.agents;
  if(Array.isArray(agentInventory)&&typeof prefs.agents==="string"){
    const parsed=parseAgentScope(prefs.agents,custom);
    if(!("error" in parsed)){
      const known=new Set(agentInventory.filter((name):name is string=>typeof name==="string").map(name=>name.trim().toLowerCase()));
      known.add("main");known.add("advisor");
      for(const name of parsed.names)if(!known.has(name))warnings.push(`Freehand agents: "${name}" is not present in the current agent inventory.`);
    }
  }
  const modelInventory=inventory?.models;
  const roleInventory=inventory?.roles??(inventory?.roleModels?Object.keys(inventory.roleModels):undefined);
  if(typeof prefs.models==="string"){
    const parsed=parseModelRules(prefs.models,custom);
    if(!("error" in parsed)){
      if(Array.isArray(modelInventory)){
        const models=modelInventory.filter((model):model is string=>typeof model==="string");
        for(const rule of parsed){
          if(rule.pattern.startsWith("@"))continue;
          if(!models.some(model=>modelPatternMatches(rule.pattern,model)))warnings.push(`Freehand models: "${rule.pattern}=${rule.preset}" matches no current model.`);
        }
      }
      // How Agents and Models combine, so neither silently cancels the other.
      if(parsed.length){
        const scope=parseAgentScope(typeof prefs.agents==="string"&&prefs.agents?prefs.agents:"main",custom);
        if(!("error" in scope)){
          if(!scope.all)warnings.push(`Freehand routing: Models rules apply only to agents listed in Agents (${formatAgentScope(scope)}); other subagents stay stock OMP even on a matching model. Add their names or all to Agents to route them.`);
          const named=Object.entries(scope.presets);
          if(named.length)warnings.push(`Freehand routing: on a model that matches a Models rule, the rule's preset replaces the Agents preset (${named.map(([agent,preset])=>`${agent}=${preset}`).join(", ")}) for that session. Narrow the Models patterns if you want an Agents preset to remain in effect.`);
        }
      }
      if(Array.isArray(roleInventory)){
        const roles=new Set(roleInventory.filter((role):role is string=>typeof role==="string").map(normalizeRole));
        for(const rule of parsed){
          if(!rule.pattern.startsWith("@"))continue;
          const role=normalizeRole(rule.pattern);
          if(!roles.has(role))warnings.push(`Freehand models: "${rule.pattern}=${rule.preset}" matches no current model role.`);
        }
      }
    }
  }
  // Model > Role > Routing: exact configs outrank Models and Agents rules, and never merge with them.
  const exactModels=configuredTargetIds(prefs,"model");
  const exactRoles=configuredTargetIds(prefs,"role");
  let hasModelRules=false;
  if(typeof prefs.models==="string"){
    const parsedModels=parseModelRules(prefs.models,custom);
    hasModelRules=!("error" in parsedModels)&&parsedModels.length>0;
  }
  if(exactModels.length>0&&exactRoles.length>0){
    warnings.push(`Freehand routing: exact model configs (${exactModels.join(", ")}) outrank exact role configs (${exactRoles.join(", ")}) on sessions running those models (they do not merge).`);
  }
  if(exactModels.length>0&&hasModelRules){
    warnings.push(`Freehand routing: exact model configs (${exactModels.join(", ")}) outrank Models rules on sessions running those models (they do not merge), so a rule for the same model has no effect there.`);
  }
  if(exactRoles.length>0&&hasModelRules){
    warnings.push(`Freehand routing: exact role configs (${exactRoles.join(", ")}) outrank Models rules when those roles run (they do not merge).`);
  }
  return warnings;
}
export function settingsConflictKeys(before:SettingsSnapshot,latest:SettingsSnapshot,touched:readonly NativeSettingKey[]):{ok:true}|{ok:false;reason:string;keys:NativeSettingKey[]} {
  if(latest.status!=="native")return {ok:false,reason:"Native plugin settings became unavailable while the editor was open.",keys:[]};
  const guarded=new Set<NativeSettingKey>(touched);
  // The routing keys are one document in practice, so touching any of them checks all of them.
  const routing:NativeSettingKey[]=["customPresets","targetConfigs","preset","agents","models"];
  if(routing.some(key=>guarded.has(key)))for(const key of routing)guarded.add(key);
  const conflicts=[...guarded].filter(key=>latest.ignored.includes(key)||latest.preferences[key]!==before.preferences[key]);
  if(conflicts.length>0){
    return {ok:false,reason:`Saved settings changed externally (${conflicts.join(", ")}) while the editor was open. Re-open to avoid overwriting them.`,keys:conflicts};
  }
  return {ok:true};
}
export function classifyModelInventory(models?:readonly string[]):{valid:string[];bare:string[]} {
  const seen=new Set<string>();
  const valid:string[]=[],bare:string[]=[];
  for(const raw of models??[]){
    if(typeof raw!=="string")continue;
    const id=raw.trim();
    if(!id||seen.has(id))continue;
    seen.add(id);
    if(validConfigTarget({kind:"model",id}))valid.push(id);else bare.push(id);
  }
  return {valid,bare};
}
// Text settings carry their own grammar; null means valid.
function nativeTextErrorForCustom(key:NativeSettingKey,text:string,custom?:CustomPresetMap):string|null {
  if(key==="targetConfigs")return parseTargetConfigs(text)?null:"Invalid model or role configs; use the configuration editor.";
  const parsed=key==="models"?parseModelRules(text,custom):key==="agents"?parseAgentScope(text,custom):key==="customPresets"?parseCustomPresets(text):null;
  return parsed&&"error" in parsed?parsed.error:null;
}
export function nativeTextError(key:NativeSettingKey,text:string,combinedPrefs?:NativePreferences):string|null {
  const custom=combinedPrefs?customPresetsFromPreferences(combinedPrefs):undefined;
  return nativeTextErrorForCustom(key,text,custom);
}
function nativeSettingValueValid(key:NativeSettingKey,field:NativeSettingField,v:unknown,custom?:CustomPresetMap):boolean {
  if(field.type==="enum")return typeof v==="string"&&(field.values as readonly string[]).includes(v);
  if(field.type==="boolean")return typeof v==="boolean";
  if(field.type==="string")return typeof v==="string"&&nativeTextErrorForCustom(key,v,custom)===null;
  return typeof v==="number"&&Number.isInteger(v)&&v>=field.min&&v<=field.max;
}
export function validateNativePreferences(value:unknown):SettingsSnapshot {
  if(!value||typeof value!=="object"||Array.isArray(value))return {status:"invalid",preferences:{},ignored:[],reason:"Native reader did not return a settings object."};
  const source=value as Record<string,unknown>;
  const preferences:NativePreferences={},ignored:string[]=[];
  let custom:CustomPresetMap|undefined;
  if(hasOwn(source,"customPresets")){
    const raw=source.customPresets;
    if(typeof raw==="string"){
      const parsed=parseCustomPresets(raw);
      if("error" in parsed)ignored.push("customPresets");
      else {preferences.customPresets=raw;custom=parsed;}
    }else ignored.push("customPresets");
  }
  for(const key of Object.keys(SETTINGS_SCHEMA) as (keyof typeof SETTINGS_SCHEMA)[]) {
    if(key==="customPresets"||!hasOwn(source,key))continue;
    if(key==="preset"&&typeof source[key]==="string"&&isLegacyPreset(source[key] as string)){
      preferences.preset=migratedPresetName(source[key] as string);
      continue;
    }
    const field=SETTINGS_SCHEMA[key],v=source[key];
    const ok=nativeSettingValueValid(key,field,v,custom);
    if(ok)Object.assign(preferences,{[key]:v as NativeSettingValue}); else ignored.push(key);
  }
  if(typeof source.preset==="string"&&isLegacyPreset(source.preset))for(const [key,value] of Object.entries(LEGACY_PRESET_MIGRATIONS[source.preset].overrides)){const settingKey=key as NativeSettingKey;if(preferences[settingKey]===undefined||preferences[settingKey]==="inherit")preferences[settingKey]=value;}
  // Unknown keys, including grants, deliberately never enter the projection.
  return {status:"native",preferences,ignored};
}
// The executable to run for the CLI fallback, or null when this process is not
// verifiably OMP: either OMP itself, or node/bun running OMP's entry point.
// Entry paths are taken as given so tests can exercise every shape.
export function nativeOmpCommand(execPath:string=process.execPath,entryPoint?:string):{executable:string;leadArgs:string[]}|null {
  const fileName=(path:string):string=>path.split(/[\\/]/).pop()??"";
  const executableName=fileName(execPath);
  if(/^omp(?:\.exe)?$/i.test(executableName))return {executable:execPath,leadArgs:[]};
  const entry=entryPoint??process.argv[1];
  if(entry&&/^(?:node|bun)(?:\.exe)?$/i.test(executableName)&&/^omp(?:\.(?:js|mjs|cjs|ts))?$/i.test(fileName(entry)))return {executable:execPath,leadArgs:[entry]};
  return null;
}
function verifiedNativeOmpCommand():{executable:string;leadArgs:string[]} {
  const native=nativeOmpCommand();
  if(native)return native;
  if(process.env.OMP_FREEHAND_NATIVE_CLI==="1")return {executable:"omp",leadArgs:[]};
  throw new Error("No verified native executable");
}
async function readThroughNativeCli(cwd:string):Promise<unknown> {
  // Only a known native executable by default. PATH fallback requires explicit
  // operator opt-in. Never invoke a shell, write settings, or launch inference.
  const {executable,leadArgs}=verifiedNativeOmpCommand();
  // Do not accidentally read another profile when a CLI --profile is present.
  if(process.argv.some(a=>a==="--profile"||a.startsWith("--profile=")))throw new Error("Explicit profile scope cannot be guaranteed");
  const pending=Promise.withResolvers<string>();
  execFile(executable,[...leadArgs,"plugin","config","list",PLUGIN_NAME,"--json"],{cwd,timeout:5000,maxBuffer:256*1024,windowsHide:true,encoding:"utf8",shell:false},(error,stdout)=>error?pending.reject(error):pending.resolve(stdout));
  const raw=await pending.promise;
  const parsed=JSON.parse(raw.replace(/^\uFEFF/,""));
  if(!parsed||typeof parsed.settings!=="object"||Array.isArray(parsed.settings)||parsed.schema?.preset?.type!=="enum"||parsed.schema?.telemetry?.type!=="enum")throw new Error("Native CLI response schema mismatch");
  return parsed.settings;
}
async function writeThroughNativeCli(cwd:string,key:NativeSettingKey,value:NativeSettingValue):Promise<void> {
  // Same verified-executable and profile-scope rules as the read fallback.
  const {executable,leadArgs}=verifiedNativeOmpCommand();
  if(process.argv.some(a=>a==="--profile"||a.startsWith("--profile=")))throw new Error("Explicit profile scope cannot be guaranteed");
  const pending=Promise.withResolvers<void>();
  execFile(executable,[...leadArgs,"plugin","config","set",PLUGIN_NAME,key,String(value)],{cwd,timeout:5000,maxBuffer:256*1024,windowsHide:true,encoding:"utf8",shell:false},(error)=>error?pending.reject(error):pending.resolve());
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
export async function writeNativeSetting(cwd:string,key:NativeSettingKey,value:NativeSettingValue,writer?:NativeSettingWriter,api?:PluginSettingsApi,preferences?:NativePreferences):Promise<void> {
  if(typeof key!=="string"||!Object.prototype.hasOwnProperty.call(SETTINGS_SCHEMA,key))throw new Error(`Unknown native setting: ${String(key)}`);
  const field=SETTINGS_SCHEMA[key];
  const custom=preferences?customPresetsFromPreferences(preferences):undefined;
  if(!nativeSettingValueValid(key,field,value,custom))throw new Error(`Invalid value for native setting ${key}.`);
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
export function effectiveUi(p:NativePreferences):UiPreferences{
  const preset=presetBundle(p.preset) as {telemetry?:string}|null;
  const telemetry=typeof p.telemetry==="string"&&p.telemetry!=="inherit"?p.telemetry:preset?.telemetry;
  return {telemetryInterval:typeof p.telemetryInterval==="number"?p.telemetryInterval:8,statusIndicator:p.statusIndicator!==false,quietStartup:p.quietStartup!==false,promptCache:p.promptCache!==false,uiTelemetry:telemetry==="ui",adaptiveTelemetry:telemetry==="adaptive",pressureThreshold:typeof p.pressureThreshold==="number"?p.pressureThreshold:60,...resolveModeSettings(p)};
}
export function loadMode(p:NativePreferences,env=process.env.OMP_FREEHAND_DISCOVERABLE):"essential"|"discoverable" {return env==="1"?"discoverable":env==="0"?"essential":p.discovery==="discoverable"?"discoverable":"essential";}
// The selected legacy row is already exact-model matched by the caller.
// Native preferences cannot resurrect an unmatched model or create authorization.
export function mergePreferences<T extends {version:1;profile:string;promptMode:string;skillMode:string;memoryMode:string;autoTelemetry:boolean;effortGrant:unknown;customTools?:string[];promptProjectContext?:boolean;cues?:CueMode;meter?:boolean;contextAccess?:ContextAccess;transcriptScope?:TranscriptScope;compactionMode?:CompactionMode;compactionReserve?:number;reminders?:RemindersMode;ttsr?:TtsrMode;intentTracing?:IntentTracingMode;bashOutput?:BashOutputMode;autoPrune?:AutoPruneMode;meterStyle?:MeterStyle;editTiming?:EditTiming}>(base:T|null|undefined,unmatched:boolean,p:NativePreferences):T|null|undefined {
  if(unmatched)return undefined;
  const overrideKeys=["preset","promptMode","toolProfile","skillMode","memoryMode","telemetry","cues","contextAccess","transcriptScope","compaction","compactionReserve","promptProjectContext","reminders","ttsr","intentTracing","bashOutput","autoPrune","meterStyle","editTiming"] as const;
  const hasOverride=overrideKeys.some(k=>{const v=p[k];return v!==undefined&&v!=="inherit";});
  if(!hasOverride)return base;
  const original=base??({version:1,profile:"context",promptMode:"normal",skillMode:"full",memoryMode:"native",autoTelemetry:false,effortGrant:null} as T);
  const preset=presetBundle(p.preset);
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
