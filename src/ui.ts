import {uiAvailable} from "./compat.ts";
import {SETTINGS_SCHEMA,validateNativePreferences,PRESETS,resolveModeSettings,nativeTextError} from "./settings.ts";
import type {NativePreferences,NativeSettingKey,NativeSettingValue,ModeSettingsBase} from "./settings.ts";
import type {SavedProfile} from "./common.ts";
export const UI_KEY="omp-freehand";
export type ModelBindingAction="enable"|"remove"|"none";
export type ModelBindingStore={model?:string|null;snapshot?:SavedProfile|null;read:()=>SavedProfile|null;write:(profile:SavedProfile|null)=>void|Promise<void>};
export type ModelBindingSummary={current:string|null;bindings:string[];hasCurrent:boolean;global:boolean;count:number};
export type ModelBindingResult={changed:boolean;action:ModelBindingAction;model:string|null;bindings:string[];reason?:string};
export function modelIdentity(ctx:any):string|null{const provider=ctx?.model?.provider,id=ctx?.model?.id;return typeof provider==="string"&&provider&&typeof id==="string"&&id?`${provider}/${id}`:null;}
export function modelBindingSummary(model:string|null,saved:SavedProfile|null):ModelBindingSummary{const bindings=!saved?.onlyModel?[]:[saved.onlyModel,...(saved.modelProfiles??[]).flatMap(row=>row.onlyModel?[row.onlyModel]:[])];return {current:model,bindings,hasCurrent:!!model&&bindings.includes(model),global:!!saved&&!saved.onlyModel,count:bindings.length};}
export const safeText=(v:unknown,max=320)=>String(v??"").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,"").slice(0,max);
export function notifyUI(ctx:any,message:string,level:"info"|"warning"|"error"="info"):void {
  if(typeof ctx?.ui?.notify!=="function")return;
  try{ctx.ui.notify(message,level);}catch{/* optional UI must not interrupt inference */}
}
export function statusLine(s:any,model:string|null){if(s.profile==="off")return "FH: off";const grant=s.effortGrant?.modelKey===model?` ≤${s.effortGrant.ceiling}`:"";return `FH: ${s.promptMode}${grant}${s.editsPaused?" · paused":""}`;}
export function updateStatus(ctx:any,s:any,model:string|null){
  if(!uiAvailable(ctx)||typeof ctx.ui.setStatus!=="function")return;
  const next=s.uiPrefs?.statusIndicator===false?undefined:statusLine(s,model);
  if(s.uiStatusKnown&&s.uiStatus===next)return;
  try{ctx.ui.setStatus(UI_KEY,next);s.uiStatus=next;s.uiStatusKnown=true;}catch{/* optional UI must not interrupt inference */}
}
export function clearUI(ctx:any,s?:any){
  if(uiAvailable(ctx)){try{ctx.ui.setStatus?.(UI_KEY,undefined);}catch{}try{ctx.ui.setWidget?.(UI_KEY,undefined);}catch{}}
  if(s){s.uiStatusKnown=false;s.lastUiPulse=undefined;}
}
export async function updateUiPulse(ctx:any,s:any,makePulse:()=>Promise<string>){
  if(!uiAvailable(ctx)||typeof ctx.ui.setWidget!=="function")return;
  if(!s.uiPrefs?.uiTelemetry||s.profile==="off"){
    if(s.lastUiPulse!==undefined){try{ctx.ui.setWidget(UI_KEY,undefined);}catch{}s.lastUiPulse=undefined;}return;
  }
  const count=s.observedTurns;
  if(s.lastUiPulse!==undefined&&count-s.lastUiPulse<(s.uiPrefs.telemetryInterval??8))return;
  try{const text=await makePulse();ctx.ui.setWidget(UI_KEY,[safeText(text,320)]);s.lastUiPulse=count;}catch{/* UI-only */}
}
export async function choose(ctx:any,title:string,options:string[]):Promise<string|undefined>{
  if(!uiAvailable(ctx)||typeof ctx.ui.select!=="function")return undefined;
  const value=await ctx.ui.select(title,options);return typeof value==="string"&&options.includes(value)?value:undefined;
}
const NATIVE_SETTING_KEYS=Object.keys(SETTINGS_SCHEMA) as NativeSettingKey[];
const escapeHtml=(value:unknown)=>String(value??"").replace(/[&<>"']/g,ch=>ch==="&"?"&amp;":ch==="<"?"&lt;":ch===">"?"&gt;":ch==='"'?"&quot;":"&#39;");
type NativeChoiceDisplay={readonly name:string;readonly description:string};
type NativeSettingDisplay={readonly label:string;readonly help:string;readonly choices?:Readonly<Record<string,NativeChoiceDisplay>>};
type NativeSettingDisplayMap={
  readonly [K in NativeSettingKey]:{readonly label:string;readonly help:string}&(
    (typeof SETTINGS_SCHEMA)[K] extends {readonly type:"enum";readonly values:readonly (infer V)[]}
      ?{readonly choices:Readonly<Record<V&string,NativeChoiceDisplay>>}
      :(typeof SETTINGS_SCHEMA)[K] extends {readonly type:"string"}
        ?{readonly choices?:never}
        :(typeof SETTINGS_SCHEMA)[K] extends {readonly type:"boolean"}
          ?{readonly choices:{readonly "true":NativeChoiceDisplay;readonly "false":NativeChoiceDisplay}}
          :{readonly choices?:never}
  );
};
export const NATIVE_SETTING_DISPLAY={
  preset:{
    label:"Preset",
    help:"Inherit keeps the saved profile; stock leaves OMP untouched. Agents and Models can give an agent or model its own preset. Presets never create grants.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the saved profile"},
      native:{name:"Native",description:"Standard prompt and full skill list"},
      stock:{name:"Stock OMP",description:"Freehand stays out: stock prompt, tools and settings"},
      balanced:{name:"Balanced",description:"Compact prompt and native tools"},
      freehand:{name:"Freehand",description:"Bash-only runtime description, transcript file, meter, no advice"},
      hybrid:{name:"Hybrid",description:"Hybrid tools with runtime description, transcript file, meter"},
      autonomous:{name:"Autonomous",description:"Freehand prompt with skill catalog"},
      raw:{name:"Raw",description:"Raw prompt with skill catalog"},
      off:{name:"Off",description:"Freehand loaded but its tools and overlays off"},
    },
  },
  promptMode:{
    label:"Prompt style",
    help:"An explicit --system-prompt-template still takes precedence.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the preset or saved profile/default"},
      normal:{name:"Normal",description:"Standard prompt with no fitting"},
      minimal:{name:"Minimal",description:"Compact prompt with fewer instructions"},
      descriptive:{name:"Descriptive",description:"Freehand runtime description; no workflow rules or reminders"},
      freehand:{name:"Freehand",description:"Freehand prompt fitting"},
      raw:{name:"Raw",description:"Unmodified prompt, no additions"},
    },
  },
  toolProfile:{
    label:"Tool access",
    help:"Never widens a restricted or off profile; dynamic grants stay explicit.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the preset or saved profile/default"},
      native:{name:"Native",description:"Native tool set plus Freehand helpers"},
      hybrid:{name:"Hybrid",description:"Core tools plus Freehand context tools"},
      bash:{name:"Bash",description:"Bash plus Freehand context tools"},
      off:{name:"Off",description:"Disable Freehand; native tools remain"},
    },
  },
  agents:{
    label:"Agents",
    help:"Where Freehand applies: comma-separated main, all (every subagent), or subagent names such as task, scout, reviewer. Add =preset for an agent's own preset, e.g. main=freehand,task=hybrid,scout=stock. Unlisted agents stay stock.",
  },
  models:{
    label:"Models",
    help:"Per-model presets, comma-separated pattern=preset; * matches anything, matched against provider/model or the id. Example: *deepseek-v4.1-flash*=stock,*opus-5.5*=freehand. Beats the agent's preset; first match wins; empty = none.",
  },
  skillMode:{
    label:"Skill list",
    help:"Catalog is compact; full uses the native skill descriptions.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the preset or saved profile/default"},
      catalog:{name:"Catalog",description:"Compact verified skill list"},
      off:{name:"Off",description:"Omit skills from the descriptive prompt"},
      full:{name:"Full",description:"Full native skill descriptions"},
    },
  },
  memoryMode:{
    label:"Memory tools",
    help:"Hybrid profile only; the native memory backend is unchanged.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the preset or saved profile/default"},
      native:{name:"Native",description:"Native memory tools in hybrid mode"},
      lean:{name:"Lean",description:"Lean memory tools in hybrid mode"},
    },
  },
  telemetry:{
    label:"Telemetry",
    help:"UI only adds no model context.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the preset or saved profile/default"},
      manual:{name:"Manual",description:"Pulse only on request"},
      auto:{name:"Auto",description:"Periodic pulse after observed turns"},
      adaptive:{name:"Adaptive",description:"Silent until pressure, bloat, or cold cache"},
      ui:{name:"UI only",description:"Local widget only; adds no model context"},
      meter:{name:"Meter",description:"One neutral meter line per interval; no advice"},
    },
  },
  telemetryInterval:{
    label:"Pulse interval",
    help:"Minimum completed turns between pulse updates (1-128).",
  },
  promptProjectContext:{
    label:"Project context",
    help:"Descriptive mode only: keep AGENTS.md, project-context, user rules and workstation info.",
    choices:{
      "true":{name:"Keep",description:"Keep project/user context after the runtime description"},
      "false":{name:"Omit",description:"Describe the runtime without project or user context blocks"},
    },
  },
  cues:{
    label:"Policy cues",
    help:"Off removes the appended policy line and advice text from pulses; tool and data sources stay available.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the preset or saved profile/default"},
      on:{name:"On",description:"Append the Freehand policy cue and advice text"},
      off:{name:"Off",description:"No appended policy cue or advice text"},
    },
  },
  reminders:{
    label:"Todo reminders",
    help:"Off disables OMP todo reminders and mid-run nudges for this session; native leaves them on.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the preset or saved profile/default"},
      native:{name:"Native",description:"Leave OMP todo reminders on"},
      off:{name:"Off",description:"Disable todo reminders and mid-run nudges this session"},
    },
  },
  ttsr:{
    label:"TTSR",
    help:"Off sets ttsr.enabled=false for this session; native leaves stream rules on.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the preset or saved profile/default"},
      native:{name:"Native",description:"Leave Time-Traveling Stream Rules on"},
      off:{name:"Off",description:"Disable native TTSR interruptions this session"},
    },
  },
  intentTracing:{
    label:"Intent tracing",
    help:"Off sets tools.intentTracing=false for this session.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the preset or saved profile/default"},
      native:{name:"Native",description:"Keep OMP's per-call intent prompt"},
      off:{name:"Off",description:"Disable per-call intent tracing this session"},
    },
  },
  bashOutput:{
    label:"Bash output",
    help:"Raw disables the shell minimizer and the per-line column cap for this session.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the preset or saved profile/default"},
      native:{name:"Native",description:"Keep OMP's minimizer and column cap"},
      raw:{name:"Raw",description:"Return raw shell output; no minimizer or column cap"},
    },
  },
  autoPrune:{
    label:"Auto-prune",
    help:"Native keeps OMP's cache-aware stale-read and useless-result pruning; off leaves pruning to the model.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the preset or saved profile/default"},
      native:{name:"Native",description:"Keep OMP's cache-aware pruning"},
      off:{name:"Off",description:"Disable read-supersede and useless-result pruning"},
    },
  },
  meterStyle:{
    label:"Meter style",
    help:"Freehand selects the FreeHand-style meter; percent keeps the compact percent format.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the preset or saved profile/default"},
      freehand:{name:"Freehand",description:"Use the FreeHand-style meter"},
      percent:{name:"Percent",description:"Keep the compact percent meter format"},
    },
  },
  editTiming:{
    label:"Edit timing",
    help:"Immediate applies saved edits before the next request; cache-aware defers them to a cache-safe boundary.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the preset or saved profile/default"},
      immediate:{name:"Immediate",description:"Apply saved edits before the next request"},
      "cache-aware":{name:"Cache-aware",description:"Apply saved edits at a cache-safe boundary"},
    },
  },
  contextAccess:{
    label:"Context access",
    help:"Choose which Freehand surface is exposed; other native tools are unchanged.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the preset or saved profile/default"},
      tool:{name:"Tool",description:"Expose freehand_context only"},
      file:{name:"Transcript file",description:"Expose the editable transcript file only"},
      both:{name:"Tool + file",description:"Expose freehand_context and the transcript file"},
    },
  },
  transcriptScope:{
    label:"Transcript scope",
    help:"Safe keeps message order; full also allows reordering.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the preset or saved profile/default"},
      safe:{name:"Safe",description:"Edit text, drop whole tool-call groups, add notes/images"},
      full:{name:"Full",description:"Safe edits plus message reordering"},
    },
  },
  compaction:{
    label:"Compaction",
    help:"Native leaves compaction policy untouched; freehand uses window-16384; last-resort uses the reserve.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the preset or saved profile/default"},
      native:{name:"Native",description:"No forced early compaction"},
      "last-resort":{name:"Last resort",description:"Early compaction at/above the reserve"},
      freehand:{name:"FreeHand",description:"Fixed threshold at contextWindow-16384"},
    },
  },
  compactionReserve:{
    label:"Last-resort reserve",
    help:"Context percent at/above which last-resort compaction may be requested (50-99).",
  },
  contextEditing:{
    label:"Context edits",
    help:"Paused bypasses overlays without deleting history.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the preset or saved profile/default"},
      enabled:{name:"Enabled",description:"Apply saved reversible overlays"},
      paused:{name:"Paused",description:"Bypass overlays; keep history"},
    },
  },
  discovery:{
    label:"Tool discovery",
    help:"Restart OMP to apply.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the preset or saved profile/default"},
      essential:{name:"Essential",description:"Essential tools at top level"},
      discoverable:{name:"Discoverable",description:"Other tools discoverable on demand"},
    },
  },
  statusIndicator:{
    label:"Status bar",
    help:"Interactive UI only.",
    choices:{
      "true":{name:"On",description:"Show compact FH status in the status bar"},
      "false":{name:"Off",description:"Hide compact FH status"},
    },
  },
  quietStartup:{
    label:"Quiet startup",
    help:"Suppress the routine Freehand startup notification.",
    choices:{
      "true":{name:"On",description:"Suppress the routine startup notice"},
      "false":{name:"Off",description:"Show the routine startup notice"},
    },
  },
  promptCache:{
    label:"Prompt cache",
    help:"Reuse exact verified prompt/skill projections within the session (local CPU only).",
    choices:{
      "true":{name:"On",description:"Reuse exact verified projections (local CPU only)"},
      "false":{name:"Off",description:"Rebuild instead of reusing cached projections"},
    },
  },
  pressureThreshold:{
    label:"Pressure threshold",
    help:"Context percent for reclaimable tool-result hotspots; 0 disables only the pressure trigger, not bloat or cold-cache triggers.",
  },
} as const satisfies NativeSettingDisplayMap;
function nativeChoiceLabel(key:NativeSettingKey,value:NativeSettingValue,withDescription=true):string{
  const choice=(NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay).choices?.[String(value)];
  if(!choice)return typeof value==="boolean"?(value?"On":"Off"):String(value);
  return withDescription&&choice.description?`${choice.name} — ${choice.description}`:choice.name;
}
function effectiveNativeSettings(preferences:NativePreferences):Record<NativeSettingKey,NativeSettingValue>{
  const validated=validateNativePreferences(preferences??{}).preferences;
  const values={} as Record<NativeSettingKey,NativeSettingValue>;
  for(const key of NATIVE_SETTING_KEYS)values[key]=validated[key]??SETTINGS_SCHEMA[key].default;
  return values;
}
function defaultBindingProfile():SavedProfile{
  const p=PRESETS.freehand,mode=resolveModeSettings({},p as ModeSettingsBase);
  return {version:1,profile:p.profile,promptMode:p.promptMode,skillMode:p.skillMode,memoryMode:p.memoryMode,autoTelemetry:p.autoTelemetry,effortGrant:null,...mode};
}
export function modelBindingSection(model:string|null,saved:SavedProfile|null):string{
  const summary=modelBindingSummary(model,saved);
  const current=summary.current?`<code>${escapeHtml(summary.current)}</code>`:"<em>unknown</em>";
  const list=summary.bindings.length?summary.bindings.map(id=>`<code>${escapeHtml(id)}</code>`).join(", "):"none";
  const options=`<option value="none" selected>No model binding change</option><option value="enable"${summary.current?"":" disabled"}>Enable Freehand for current model</option><option value="remove"${summary.hasCurrent?"":" disabled"}>Remove binding for current model</option>`;
  return `<fieldset><legend>Model binding</legend><p><strong>Current model:</strong> ${current}</p><p><strong>Saved exact-model bindings:</strong> ${list}</p><p><label for="omp-freehand-modelBinding">Model binding</label><select name="modelBinding" id="omp-freehand-modelBinding">${options}</select><small>Enable saves the current Freehand settings for this exact model; other models keep stock OMP.</small></p></fieldset>`;
}
export async function applyModelBinding(action:ModelBindingAction,io:ModelBindingStore):Promise<ModelBindingResult>{
  const model=io.model??null;
  let saved:SavedProfile|null;
  try{saved=io.read();}catch(e){return {changed:false,action,model,bindings:[],reason:String(e)};}
  const summary=modelBindingSummary(model,saved);
  if(action==="none")return {changed:false,action,model,bindings:summary.bindings};
  if(!model)return {changed:false,action,model,bindings:summary.bindings,reason:"Current model identity unavailable."};
  if(action==="enable"){
    const rows=saved?.onlyModel?[saved,...(saved.modelProfiles??[])]:[];
    const others=rows.filter(row=>row.onlyModel&&row.onlyModel!==model).map(({modelProfiles:_modelProfiles,...row})=>row);
    if(others.length>=16)return {changed:false,action,model,bindings:summary.bindings,reason:"Maximum 16 model bindings; remove one first."};
    const base=io.snapshot??(saved&&!saved.onlyModel?saved:defaultBindingProfile());
    const {onlyModel:_onlyModel,modelProfiles:_modelProfiles,...rest}=base;
    const next:SavedProfile={...rest,version:1,onlyModel:model,...(others.length?{modelProfiles:others}:{})};
    try{await io.write(next);}catch(e){return {changed:false,action,model,bindings:summary.bindings,reason:String(e)};}
    return {changed:true,action,model,bindings:modelBindingSummary(model,next).bindings};
  }
  if(!saved?.onlyModel)return {changed:false,action,model,bindings:summary.bindings,reason:"No saved exact-model binding to remove."};
  const rows=[saved,...(saved.modelProfiles??[])];
  const rest=rows.filter(row=>row.onlyModel!==model).map(({modelProfiles:_modelProfiles,...row})=>row);
  if(rest.length===rows.length)return {changed:false,action,model,bindings:summary.bindings,reason:`No saved binding for ${model}.`};
  const next:SavedProfile|null=rest.length?{...rest[0],modelProfiles:rest.slice(1).length?rest.slice(1):undefined}:null;
  try{await io.write(next);}catch(e){return {changed:false,action,model,bindings:summary.bindings,reason:String(e)};}
  return {changed:true,action,model,bindings:next?modelBindingSummary(model,next).bindings:[]};
}
export async function editModelBinding(ctx:any,io:ModelBindingStore,action?:ModelBindingAction):Promise<ModelBindingResult>{
  const model=io.model??modelIdentity(ctx);
  let saved:SavedProfile|null;
  try{saved=io.read();}catch(e){return {changed:false,action:action??"none",model,bindings:[],reason:String(e)};}
  const summary=modelBindingSummary(model,saved);
  let chosen=action;
  if(!chosen){
    const choices=["Cancel"];
    if(!summary.hasCurrent)choices.unshift("Enable Freehand for current model");
    if(summary.hasCurrent)choices.unshift("Remove binding for current model");
    const picked=await choose(ctx,`Freehand model · ${model??"unknown"}`,choices);
    if(picked==="Enable Freehand for current model")chosen="enable";
    if(picked==="Remove binding for current model")chosen="remove";
  }
  if(!chosen||chosen==="none")return {changed:false,action:"none",model,bindings:summary.bindings};
  if(!model)return {changed:false,action:chosen,model,bindings:summary.bindings,reason:"Current model identity unavailable."};
  if(!await confirmUI(ctx,chosen==="enable"?"Enable Freehand for current model":"Remove model binding",`${chosen==="enable"?"Save current Freehand settings as an exact-model binding for":"Remove the exact-model binding for"} ${model}? Other models stay stock OMP.`))return {changed:false,action:chosen,model,bindings:summary.bindings,reason:"Cancelled"};
  const result=await applyModelBinding(chosen,{...io,model});
  notifyUI(ctx,result.changed?`Freehand model binding ${chosen==="enable"?"saved":"removed"} for ${model}.`:`Freehand model binding unchanged: ${result.reason??"no change"}`,result.changed?"info":"warning");
  return result;
}
export function nativeSettingsForm(values:Record<NativeSettingKey,NativeSettingValue>,models?:{model:string|null;saved:SavedProfile|null}):string{
  const rows=NATIVE_SETTING_KEYS.map(key=>{
    const field=SETTINGS_SCHEMA[key],display=NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay,id=`omp-freehand-${key}`,current=values[key]??SETTINGS_SCHEMA[key].default;
    const label=`<label for="${id}">${escapeHtml(display.label)}</label>`;
    const help=display.help?`<small>${escapeHtml(display.help)}</small>`:"";
    if(field.type==="enum"){
      const options=field.values.map(value=>`<option value="${escapeHtml(value)}"${value===current?" selected":""}>${escapeHtml(nativeChoiceLabel(key,value))}</option>`).join("");
      return `<p>${label}<select name="${escapeHtml(key)}" id="${id}">${options}</select>${help}</p>`;
    }
    if(field.type==="boolean"){
      const selected=current===true?"true":"false";
      const options=["true","false"].map(value=>`<option value="${value}"${value===selected?" selected":""}>${escapeHtml(nativeChoiceLabel(key,value==="true"))}</option>`).join("");
      return `<p>${label}<select name="${escapeHtml(key)}" id="${id}">${options}</select>${help}</p>`;
    }
    if(field.type==="string"){
      return `<p>${label}<input type="text" name="${escapeHtml(key)}" id="${id}" value="${escapeHtml(current)}" spellcheck="false"${key==="agents"?" required":""}>${help}</p>`;
    }
    return `<p>${label}<input type="number" name="${escapeHtml(key)}" id="${id}" value="${escapeHtml(current)}" min="${field.min}" max="${field.max}" step="1" required>${help}</p>`;
  });
  const modelSection=models?modelBindingSection(models.model,models.saved):"";
  return `<form><h2>Freehand plugin settings</h2><p>Click a choice directly, or click +N to show the rest. Submit to review your changes before saving.</p>${rows.join("")}${modelSection}</form>`;
}
export type NativeSettingChange={key:NativeSettingKey;value:NativeSettingValue};
export function formatNativeSettingsReview(preferences:NativePreferences,changes:readonly NativeSettingChange[]):string{
  const current=effectiveNativeSettings(preferences);
  return changes.map(({key,value})=>`${(NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay).label}: ${nativeChoiceLabel(key,current[key],false)} → ${nativeChoiceLabel(key,value,false)}`).join("\n");
}
export async function editNativeSettings(ctx:any,preferences:NativePreferences,models?:ModelBindingStore):Promise<NativeSettingChange[]>{
  if(typeof ctx?.ui?.formDialog!=="function"){
    const change=await chooseNativeSetting(ctx,preferences);
    return change?[change]:[];
  }
  const current=effectiveNativeSettings(preferences);
  let saved:SavedProfile|null=null;
  if(models){try{saved=models.saved??models.read();}catch{/* the form stays usable without a readable profile */}}
  const result=await ctx.ui.formDialog(nativeSettingsForm(current,models?{model:models.model??modelIdentity(ctx),saved}:undefined));
  if(!result||result.timedOut)return [];
  const data=result.data;
  if(!data||typeof data!=="object"||Array.isArray(data))return [];
  const submitted:Record<string,unknown>={};
  for(const key of NATIVE_SETTING_KEYS){
    if(!Object.prototype.hasOwnProperty.call(data,key))continue;
    const field=SETTINGS_SCHEMA[key],raw=(data as Record<string,unknown>)[key];
    if(raw===undefined)continue;
    if(field.type==="enum")submitted[key]=raw;
    else if(field.type==="boolean")submitted[key]=raw==="true"?true:raw==="false"?false:undefined;
    else if(field.type==="string")submitted[key]=typeof raw==="string"?raw.trim():undefined;
    else submitted[key]=typeof raw==="number"?raw:undefined;
  }
  const validated=validateNativePreferences(submitted);
  if(validated.status!=="native"||validated.ignored.length){notifyUI(ctx,"Invalid Freehand plugin settings submission; no changes saved.","warning");return [];}
  const changes:NativeSettingChange[]=[];
  for(const key of NATIVE_SETTING_KEYS){
    const value=validated.preferences[key];
    if(value!==undefined&&value!==current[key])changes.push({key,value});
  }
  const action=(data as Record<string,unknown>).modelBinding;
  if(models&&(action==="enable"||action==="remove")){
    const applied=await applyModelBinding(action,{...models,model:models.model??modelIdentity(ctx)});
    notifyUI(ctx,applied.changed?`Freehand model binding ${action==="enable"?"saved":"removed"} for ${applied.model}.`:`Freehand model binding unchanged: ${applied.reason??"no change"}`,applied.changed?"info":"warning");
  }
  return changes;
}
async function chooseNativeSetting(ctx:any,preferences:NativePreferences):Promise<{key:NativeSettingKey;value:NativeSettingValue}|undefined>{
  if(!uiAvailable(ctx)||typeof ctx.ui.select!=="function")return undefined;
  const prefs=preferences??{};
  const rows=NATIVE_SETTING_KEYS.map(key=>{
    const field=SETTINGS_SCHEMA[key],value=prefs[key]??field.default;
    return {key,label:`${key} · ${value}`};
  });
  const selected=await choose(ctx,"Freehand plugin settings",rows.map(row=>row.label));
  const row=selected===undefined?undefined:rows.find(item=>item.label===selected);
  if(!row)return undefined;
  const key=row.key,field=SETTINGS_SCHEMA[key],current=prefs[key]??field.default,title=`Freehand · ${key}`;
  if(field.type==="enum"){
    const value=await choose(ctx,title,[...field.values]);
    return value===undefined||value===current?undefined:{key,value};
  }
  if(field.type==="boolean"){
    const pick=await choose(ctx,title,["true","false"]);
    if(pick===undefined)return undefined;
    const value=pick==="true";
    return value===current?undefined:{key,value};
  }
  if(field.type==="string"){
    if(typeof ctx.ui.input!=="function"){notifyUI(ctx,"Native text input unavailable; setting unchanged.","warning");return undefined;}
    const raw=await ctx.ui.input(title,String(current));
    if(raw===null||raw===undefined)return undefined;
    const text=String(raw).trim();
    const error=nativeTextError(key,text);
    if(error){notifyUI(ctx,`${key}: ${error} Setting unchanged.`,"warning");return undefined;}
    return text===current?undefined:{key,value:text};
  }
  if(typeof ctx.ui.input!=="function"){notifyUI(ctx,"Native text input unavailable; setting unchanged.","warning");return undefined;}
  const raw=await ctx.ui.input(title,String(current));
  if(raw===null||raw===undefined)return undefined;
  const text=String(raw).trim();
  if(!text)return undefined;
  const value=Number(text);
  if(!Number.isInteger(value)||value<field.min||value>field.max){notifyUI(ctx,`${key} must be an integer between ${field.min} and ${field.max}. Setting unchanged.`,"warning");return undefined;}
  return value===current?undefined:{key,value};
}
export async function confirmUI(ctx:any,title:string,message:string):Promise<boolean>{return uiAvailable(ctx)&&typeof ctx.ui.confirm==="function"&&await ctx.ui.confirm(title,message)===true;}
export async function controlCenter(ctx:any,run:(cmd:string)=>Promise<unknown>,s:any){
  if(!uiAvailable(ctx)||typeof ctx.ui.select!=="function")return run("status");
  const map:Record<string,string>={"Status / diagnostics":"status","Edit saved plugin settings":"settings","Change session preset":"preset","Configure session":"configure","Resource pulse":"pulse","Usage & perf telemetry":"perf","Detailed native usage":"resources","Linked journal accounting":"resources tree","Context explorer":"explore","Save exact model preferences (legacy)":"profile save model","Reload saved/native preferences":"settings reload","Disable for this session":"off"};
  const selection=await choose(ctx,`Freehand V40 · ${safeText(s.profile)} / ${safeText(s.promptMode)}`,Object.keys(map));
  if(!selection)return;
  if(selection.startsWith("Save")&&!await confirmUI(ctx,"Save preferences","Persist current preferences and any existing exact-model effort grant in the scoped legacy profile? Native plugin fields remain authoritative on restart."))return;
  if(selection.startsWith("Disable")&&!await confirmUI(ctx,"Disable Freehand","Restore native selection and bypass overlays for this session? Originals and saved edits remain."))return;
  return run(map[selection]);
}
