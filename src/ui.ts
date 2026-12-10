import {uiAvailable} from "./compat.ts";
import {SETTINGS_SCHEMA,validateNativePreferences,PRESETS,resolveModeSettings,nativeTextError} from "./settings.ts";
import type {NativePreferences,NativeSettingKey,NativeSettingValue,ModeSettingsBase} from "./settings.ts";
import type {SavedProfile} from "./common.ts";
import {SETTING_DOCS,settingHelp} from "./setting-docs.ts";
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
type NativeChoiceDisplay={readonly name:string;readonly description:string;readonly detail:string};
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
export const NATIVE_SETTING_DISPLAY=SETTING_DOCS satisfies NativeSettingDisplayMap;
function nativeChoiceLabel(key:NativeSettingKey,value:NativeSettingValue,withDescription=true):string{
  const choice=(NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay).choices?.[String(value)];
  if(!choice)return typeof value==="boolean"?(value?"On":"Off"):String(value)||"(empty)";
  return withDescription&&choice.description?`${choice.name} — ${choice.description}`:choice.name;
}
// What a new value changes: the choice's detail, or the setting's help for text and numbers.
function nativeChangeDetail(key:NativeSettingKey,value:NativeSettingValue):string{
  const display=NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay;
  return display.choices?.[String(value)]?.detail??display.help;
}
// Picker rows "value — short description", mapped back to the value.
async function chooseDescribed(ctx:any,title:string,key:NativeSettingKey,values:readonly string[]):Promise<string|undefined>{
  const choices=(NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay).choices;
  const rows=values.map(value=>({value,label:choices?.[value]?.description?`${value} — ${choices[value].description}`:value}));
  const picked=await choose(ctx,title,rows.map(row=>row.label));
  return rows.find(row=>row.label===picked)?.value;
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
    // The setting's purpose, then what each choice changes.
    const choices=display.choices?`<ul>${Object.values(display.choices).map(choice=>`<li><strong>${escapeHtml(choice.name)}</strong>: ${escapeHtml(choice.detail)}</li>`).join("")}</ul>`:"";
    const help=`<small>${escapeHtml(display.help)}</small>${choices}`;
    if(field.type==="enum"){
      const options=field.values.map(value=>`<option value="${escapeHtml(value)}"${value===current?" selected":""}>${escapeHtml(nativeChoiceLabel(key,value))}</option>`).join("");
      return `<fieldset><legend>${escapeHtml(display.label)}</legend><p>${label}<select name="${escapeHtml(key)}" id="${id}">${options}</select></p>${help}</fieldset>`;
    }
    if(field.type==="boolean"){
      const selected=current===true?"true":"false";
      const options=["true","false"].map(value=>`<option value="${value}"${value===selected?" selected":""}>${escapeHtml(nativeChoiceLabel(key,value==="true"))}</option>`).join("");
      return `<fieldset><legend>${escapeHtml(display.label)}</legend><p>${label}<select name="${escapeHtml(key)}" id="${id}">${options}</select></p>${help}</fieldset>`;
    }
    if(field.type==="string"){
      return `<fieldset><legend>${escapeHtml(display.label)}</legend><p>${label}<input type="text" name="${escapeHtml(key)}" id="${id}" value="${escapeHtml(current)}" spellcheck="false"${key==="agents"?" required":""}></p>${help}</fieldset>`;
    }
    return `<fieldset><legend>${escapeHtml(display.label)}</legend><p>${label}<input type="number" name="${escapeHtml(key)}" id="${id}" value="${escapeHtml(current)}" min="${field.min}" max="${field.max}" step="${field.step}" required></p>${help}</fieldset>`;
  });
  const modelSection=models?modelBindingSection(models.model,models.saved):"";
  return `<form><h2>Freehand plugin settings</h2><p>Each setting lists what every choice changes. Inherit uses the preset or your saved profile. Settings saved here apply to new sessions and to this one after reload; /freehand configure changes only this session. Submit to review your changes before saving.</p>${rows.join("")}${modelSection}</form>`;
}
export type NativeSettingChange={key:NativeSettingKey;value:NativeSettingValue};
export function formatNativeSettingsReview(preferences:NativePreferences,changes:readonly NativeSettingChange[]):string{
  const current=effectiveNativeSettings(preferences);
  return changes.map(({key,value})=>`${(NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay).label}: ${nativeChoiceLabel(key,current[key],false)} → ${nativeChoiceLabel(key,value,false)}\n  ${nativeChangeDetail(key,value)}`).join("\n");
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
  const key=row.key,field=SETTINGS_SCHEMA[key],current=prefs[key]??field.default;
  const display=NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay,title=`Freehand · ${display.label} — ${display.help}`;
  if(field.type==="enum"){
    const value=await chooseDescribed(ctx,title,key,field.values);
    return value===undefined||value===current?undefined:{key,value};
  }
  if(field.type==="boolean"){
    const pick=await chooseDescribed(ctx,title,key,["true","false"]);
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
