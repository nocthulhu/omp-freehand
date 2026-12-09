import {uiAvailable} from "./compat.ts";
export const UI_KEY="omp-freehand";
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
export async function confirmUI(ctx:any,title:string,message:string):Promise<boolean>{return uiAvailable(ctx)&&typeof ctx.ui.confirm==="function"&&await ctx.ui.confirm(title,message)===true;}
export async function controlCenter(ctx:any,run:(cmd:string)=>Promise<unknown>,s:any){
  if(!uiAvailable(ctx)||typeof ctx.ui.select!=="function")return run("status");
  const map:Record<string,string>={"Status / diagnostics":"status","Native plugin settings":"settings","Change session preset":"preset","Configure session":"configure","Resource pulse":"pulse","Usage & perf telemetry":"perf","Detailed native usage":"resources","Linked journal accounting":"resources tree","Context explorer":"explore","Save exact model preferences (legacy)":"profile save model","Reload saved/native preferences":"settings reload","Disable for this session":"off"};
  const selection=await choose(ctx,`Freehand V40 · ${safeText(s.profile)} / ${safeText(s.promptMode)}`,Object.keys(map));
  if(!selection)return;
  if(selection.startsWith("Save")&&!await confirmUI(ctx,"Save preferences","Persist current preferences and any existing exact-model effort grant in the scoped legacy profile? Native plugin fields remain authoritative on restart."))return;
  if(selection.startsWith("Disable")&&!await confirmUI(ctx,"Disable Freehand","Restore native selection and bypass overlays for this session? Originals and saved edits remain."))return;
  return run(map[selection]);
}
