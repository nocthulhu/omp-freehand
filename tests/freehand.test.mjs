import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import freehand from '../src/core.ts';
import plugin from '../src/index.ts';
import {validateNativePreferences,mergePreferences,readNativeSettings,writeNativeSetting,SETTINGS_SCHEMA,loadMode,effectiveUi,PRESETS,parseCustomPresets} from '../src/settings.ts';
import {SETTING_DOCS} from '../src/setting-docs.ts';
import {resolveProfilePath,compatibility} from '../src/compat.ts';
import {TRANSCRIPT_TRANSACTION_ENTRY,stageTranscriptTransaction} from '../src/transcript-journal.ts';
import {readProfile,saveProfile,validateProfile,normalizeUsage,ENTRY,BATCH_ENTRY} from '../src/common.ts';
import {scanContextBranch,readEdits,historySearch,contextGroups,outputDiscovery,textOf,eligible} from '../src/context.ts';
import {prepareCatalog,prepareSelectedTactics} from '../src/prompt.ts';
import {prepareCached,promptCacheKey,samePromptKey} from '../src/perf.ts';
import {treeResources,resourceLedger,usageFrom,reclaimableSummary,shouldAlertPulse} from '../src/resources.ts';
import {operationHelp} from '../src/capabilities.ts';
import {statusLine,safeText,notifyUI} from '../src/ui.ts';
import {readInterventionSettings} from '../src/interventions.ts';
const DETAIL=(key,value)=>`  ${SETTING_DOCS[key].choices?.[value]?.detail??SETTING_DOCS[key].help}`;
test('every setting and choice is documented, and the manifest carries the full text',()=>{
  const m=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url)));
  assert.equal(m.version, "0.40.1");
  for(const [key,field] of Object.entries(SETTINGS_SCHEMA)){
    const doc=SETTING_DOCS[key];
    assert.ok(doc?.label&&doc.help.length>=40,`${key} needs a label and a real explanation`);
    const values=field.type==='enum'?field.values:field.type==='boolean'?['true','false']:[];
    for(const value of values){
      const choice=doc.choices?.[value];
      assert.ok(choice?.name&&choice.description&&choice.detail,`${key}=${value} needs name, description and detail`);
      assert.ok(field.description.includes(`${value}: ${choice.detail}`),`manifest description for ${key} explains ${value}`);
    }
    if(doc.choices)assert.deepEqual(Object.keys(doc.choices).sort(),[...values].sort(),`${key} documents exactly its values`);
    assert.ok(field.description.startsWith(doc.help));
    assert.equal(m.omp.settings[key].description,field.description,`package.json description for ${key} is regenerated`);
  }
});
const text=text=>({type:'text',text}),call=(id,name)=>({type:'toolCall',id,name,arguments:{x:'private argument'}});
const result=(id,name,body)=>({role:'toolResult',toolCallId:id,toolName:name,content:[text(body)]});
const msg=(id,role,content,more={})=>({id,type:'message',message:{role,content,...more}});
const usage=(cost=1)=>({input:10,output:5,cacheRead:90,cacheWrite:10,cost:{total:cost}});
const legacy={version:1,profile:'context',memoryMode:'native',promptMode:'minimal',skillMode:'catalog',autoTelemetry:false,effortGrant:null};
const model={provider:'test',id:'model',api:'anthropic-messages',thinking:{efforts:['low','medium','high','max']}};
const temp=t=>{const d=fs.mkdtempSync(path.join(os.tmpdir(),'fh-test-'));t.after(()=>fs.rmSync(d,{recursive:true,force:true}));return d;};
const sample=()=>{const a=result('a','read','Case [ABC] '+'A'.repeat(500)),b=result('b','bash','Case [ABC] '+'B'.repeat(600)),c=result('c','grep','next evidence '+'C'.repeat(400));return [msg('u1','user','Case [ABC] requirement'),msg('a1','assistant',[text('Case [ABC] design'),{type:'thinking',thinking:'REASON_SECRET'},call('a','read'),call('b','bash')]),{id:'r1',type:'message',message:a},{id:'r2',type:'message',message:b},msg('u2','user',[text('next request')]),msg('a2','assistant',[call('c','grep')]),{id:'r3',type:'message',message:c}];};
const zNode={optional(){return this}},z=new Proxy({}, {get:()=>()=>zNode});
async function host(t,opt={}){
  const dir=temp(t),profilePath=path.join(dir,'freehand-profile.json');if(opt.saved)saveProfile(opt.saved,profilePath);
  const events={},commands={},tools={},notifications=[],status=[],widgets=[],dialogs=[],queue=[],confirmQueue=[],writes=[],forms=[],formQueue=[];
  let native=opt.nativeTools??['bash','read','grep','task','context_notes','new_context','recall','edit','write'];
  let selection=native.slice(),effort='high',sets=0,branchReads=0,ledgerReads=0,settingsReads=0,config=opt.config??{};
  const setConfig=x=>config=x;
  const branch=sample(),journal=()=>branch;
  const formDialog=opt.form===false?undefined:async(html,options)=>{forms.push({html,options});const q=formQueue.shift();return typeof q==='function'?q(html,options):q;};
  const ctx={agent:{kind:'main'},cwd:dir,model:{...model},hasUI:!!opt.ui,waitForIdle:async()=>{},skills:[],getContextUsage:()=>({tokens:1234,contextWindow:10000}),models:{list:()=>[model],current:()=>model},sessionManager:{getSessionId:()=> 'root',getBranch:()=>{branchReads++;return journal();},getUsageStatistics:()=>{ledgerReads++;return {cost:2,subagentCost:0,input:1,output:5,cacheRead:9,cacheWrite:1,totalTokens:16};}},ui:{notify:(x,type)=>notifications.push({x,type}),setStatus:(k,v)=>status.push({k,v}),setWidget:(k,v)=>widgets.push({k,v}),formDialog,select:async(title,options)=>{dialogs.push({title,options});const q=queue.shift();return typeof q==='function'?q(options,title):typeof q==='number'?options[q]:q;},confirm:async(title,message)=>{dialogs.push({title,message});return confirmQueue.shift()??false;},input:async(title,placeholder)=>{dialogs.push({title,placeholder});return queue.shift();}}};
  if(opt.custom)ctx.ui.custom=opt.custom;

  const pi={zod:z,on:(name,fn)=>events[name]=fn,registerTool:def=>tools[def.name]=def,registerCommand:(name,def)=>commands[name]=def,getActiveTools:()=>selection.slice(),getAllTools:()=>[...new Set([...native,...Object.keys(tools),...(opt.duplicate?['freehand_context']:[])])].map(name=>({name})),setActiveTools:async names=>{sets++;selection=names.slice()},getThinkingLevel:()=>effort,setThinkingLevel:x=>{effort=x},appendEntry:async(customType,data)=>branch.push({type:'custom',customType,data})};
  const writeSetting=opt.writeSetting??(async(name,cwd,key,value)=>{writes.push({name,cwd,key,value});setConfig({...config,[key]:value});});
  const f=opt.factory??freehand;f(pi,{nativeSettings:!!opt.native,readSettings:async()=>{settingsReads++;if(config instanceof Error)throw config;return config;},writeSetting,resolvePath:async()=>({path:opt.noScope?null:profilePath,source:'test-scope'}),...(opt.nativeAdapter?{nativeAdapter:opt.nativeAdapter}:{}),host:opt.host});
  if(!opt.defer)await events.session_start({},ctx);
  const execute=async(params,other=ctx,signal)=>{const r=await tools.freehand_context.execute('call',params,signal,undefined,other);return r.content[0].text;};
  const run=async cmd=>{await commands.freehand.handler(cmd,ctx);return notifications.at(-1)?.x??''};
  const observe=()=>events.context({messages:branch.filter(x=>x.type==='message').map(x=>x.message)},ctx);
  const prep=(blocks=['ordinary system prompt'])=>events.before_agent_start({systemPrompt:blocks},ctx);
  const turn=async()=>events.turn_end({turnIndex:branch.length,message:{role:'assistant',usage:usage()}},ctx);
  const toolResult=(e={toolName:'read'})=>events.tool_result(e,ctx);
  t.after(async()=>{try{await events.session_shutdown?.({},ctx);}catch{}});
  return {dir,profilePath,ctx,pi,events,commands,tools,branch,notifications,status,widgets,dialogs,forms,queue,formQueue,confirmQueue,writes,execute,run,observe,prep,turn,toolResult,get config(){return config},get selection(){return selection},get effort(){return effort},get sets(){return sets},get branchReads(){return branchReads},get ledgerReads(){return ledgerReads},get settingsReads(){return settingsReads},setConfig};
}
const decodeHtml=s=>String(s).replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi,(_,n)=>String.fromCodePoint(parseInt(n,16))).replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
const tagAttrs=tag=>Object.fromEntries([...String(tag).matchAll(/\s([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)].map(m=>[m[1].toLowerCase(),decodeHtml(m[2]??m[3]??m[4]??'')]));
function formControls(html){
  const out=new Map();
  for(const block of String(html).matchAll(/<select\b[^>]*>[\s\S]*?<\/select>/gi)){
    const attrs=tagAttrs(block[0].match(/^<select\b[^>]*>/i)[0]);
    if(!attrs.name)continue;
    const rows=[...block[0].matchAll(/<option\b[^>]*>([\s\S]*?)<\/option>/gi)].map(m=>{const option=tagAttrs(m[0].match(/^<option\b[^>]*>/i)[0]);return {value:option.value??'',selected:'selected' in option,text:decodeHtml(m[1].replace(/<[^>]*>/g,'')).replace(/\s+/g,' ').trim()};});
    out.set(attrs.name,{kind:'select',name:attrs.name,multiple:'multiple' in attrs,options:rows,selected:rows.find(row=>row.selected)?.value});
  }
  for(const tag of String(html).matchAll(/<input\b[^>]*>/gi)){
    const attrs=tagAttrs(tag[0]);
    if(!attrs.name)continue;
    if(attrs.type==='radio'||attrs.type==='checkbox'){
      const row={value:attrs.value??'',checked:'checked' in attrs};
      const existing=out.get(attrs.name);
      if(existing?.kind==='choice')existing.options.push(row);
      else out.set(attrs.name,{kind:'choice',name:attrs.name,options:[row],selected:row.checked?row.value:undefined});
    } else out.set(attrs.name,{kind:'input',name:attrs.name,type:attrs.type??'text',value:attrs.value??'',min:attrs.min,max:attrs.max});
  }
  return out;
}
function formLabels(html){
  const out=new Map();
  for(const label of String(html).matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/gi)){
    const attrs=tagAttrs(label[0].match(/^<label\b[^>]*>/i)[0]);
    if(attrs.for)out.set(attrs.for.replace(/^omp-freehand-/,''),decodeHtml(label[1].replace(/<[^>]*>/g,'')).replace(/\s+/g,' ').trim());
  }
  return out;
}
function formChoice(control){
  assert(control, 'expected a form control');
  const options=control.options.map(option=>option.value);
  const selectedRows=control.kind==='select'?control.options.filter(option=>option.selected):control.options.filter(option=>option.checked);
  assert.equal(selectedRows.length,1,`exactly one selected option for ${control.name}`);
  return {kind:control.kind,options,selected:selectedRows[0].value};
}
function assertNativeForm(html,current){
  const controls=formControls(html),labels=formLabels(html);
  assert.equal(labels.get('toolProfile'),'Tool access');
  const presetControl=controls.get('preset');
  const preset=formChoice(presetControl);
  assert(['select','choice'].includes(preset.kind));
  assert.deepEqual([...preset.options].sort(),[...SETTINGS_SCHEMA.preset.values].sort());
  assert.equal(preset.selected,String(current.preset??'inherit'));
  const inherit=presetControl.options.find(option=>option.value==='inherit');
  assert(inherit,'preset offers inherit');
  assert.match(inherit.text,/saved profile/i);
  for(const [key,field] of Object.entries(SETTINGS_SCHEMA)){
    if(key==='targetConfigs'){assert.ok(!controls.has(key),'target configs are kept out of the raw form');continue;}
    const control=controls.get(key);assert(control,`form includes ${key}`);
    assert(labels.get(key),`form labels ${key}`);
    const expected=String(current[key]??field.default);
    if(field.type==='number'){
      assert.equal(control.kind,'input');assert.equal(control.type,'number');assert.equal(control.value,expected);assert.equal(control.min,String(field.min));assert.equal(control.max,String(field.max));
    } else if(field.type==='string'){
      assert.equal(control.kind,'input');assert.equal(control.type,'text');assert.equal(control.value,expected);
    } else {
      const choice=formChoice(control);
      const offered=field.type==='boolean'?['true','false']:field.values.filter(value=>!(key==='toolProfile'&&value==='off'&&expected!=='off'));
      assert.deepEqual([...choice.options].sort(),[...offered].sort());
      assert.equal(choice.selected,expected);
      if(field.type==='enum')for(const option of control.options)assert(option.text.length>option.value.length,`${key}=${option.value} explains its wire value`);
    }
  }
}
const j=JSON.parse;
const transactionEntries=h=>h.branch.filter(e=>e.customType===TRANSCRIPT_TRANSACTION_ENTRY);
const transactionCommits=h=>transactionEntries(h).filter(e=>e.data?.kind==='commit');
const transactionRollbacks=h=>transactionEntries(h).filter(e=>e.data?.kind==='rollback');
// Legacy standalone fixture hash, plus pure-function parity against it.
test('legacy standalone fixture is unchanged',()=>assert.equal(createHash('sha256').update(fs.readFileSync(new URL('./fixtures/legacy-standalone.ts',import.meta.url))).digest('hex'),'1cd025b70f31d3e065ea8c19943db90c65560d89eceacd19ad00991a88015726'));
test('manifest matches native preference schema',()=>{const m=j(fs.readFileSync(new URL('../package.json',import.meta.url)));assert.deepEqual(Object.keys(m.omp.settings).sort(),Object.keys(SETTINGS_SCHEMA).sort());for(const [k,s] of Object.entries(SETTINGS_SCHEMA)){const x=m.omp.settings[k];assert.equal(x.type,s.type);assert.equal(x.default,s.default);if(s.type==='enum')assert.deepEqual(x.values,s.values);if(s.type==='number'){assert.equal(x.min,s.min);assert.equal(x.max,s.max);}}});
test('preferences reject malformed and ignore grants',()=>{const r=validateNativePreferences({preset:'balanced',telemetryInterval:2.5,contextEditing:'pause',statusIndicator:'true',effortGrant:{modelKey:'test/model',ceiling:'max'},dynamicGrant:['bash'],unknown:123});assert.deepEqual(r.preferences,{preset:'balanced'});assert.deepEqual(r.ignored.sort(),['contextEditing','statusIndicator','telemetryInterval']);});
test('native inheritance preserves exact profile and grants',()=>{const base={...legacy,effortGrant:{modelKey:'test/model',ceiling:'max'}};assert.deepEqual(mergePreferences(base,false,{}),base);assert.deepEqual(mergePreferences(base,false,{preset:'balanced'}).effortGrant,base.effortGrant);assert.equal(mergePreferences(base,true,{preset:'raw'}),undefined);});
test('preset never creates grant or resurrects saved off',()=>{assert.equal(mergePreferences(null,false,{preset:'autonomous'}).effortGrant,null);assert.equal(mergePreferences({...legacy,profile:'off'},false,{preset:'raw',toolProfile:'native'}).profile,'off');assert.equal(mergePreferences(legacy,false,{preset:'off',toolProfile:'native'}).profile,'off');});
test('restricted legacy profile cannot be widened by plugin preferences',()=>{const c={...legacy,profile:'custom',customTools:['read']};assert.equal(mergePreferences(c,false,{preset:'raw',toolProfile:'native'}).profile,'custom');assert.deepEqual(mergePreferences(c,false,{preset:'balanced'}).customTools,['read']);});
test('native read fails closed and standalone skips reader',async()=>{let n=0;assert.equal((await readNativeSettings('.',false,async()=>{n++})).status,'standalone');assert.equal(n,0);assert.equal((await readNativeSettings('.',true,async()=>{throw Error('missing')})).status,'unavailable');assert.equal((await readNativeSettings('.',true,async()=>({telemetry:'ui'}))).preferences.telemetry,'ui');});
test('native discovery environment override and numeric defaults',()=>{assert.equal(loadMode({discovery:'discoverable'},'0'),'essential');assert.equal(loadMode({},'1'),'discoverable');assert.equal(loadMode({discovery:'discoverable'},''),'discoverable');assert.equal(effectiveUi({}).telemetryInterval,8);});
test('profile roundtrip with model rows and exact grant',t=>{const d=temp(t),p=path.join(d,'p.json');const v={...legacy,onlyModel:'test/model',effortGrant:{modelKey:'test/model',ceiling:'max'},modelProfiles:[{...legacy,onlyModel:'test/other'}]};saveProfile(v,p);assert.deepEqual(readProfile(p),v);assert.throws(()=>saveProfile(v,null));assert.throws(()=>validateProfile({...v,modelProfiles:[{...legacy,onlyModel:'test/model'}]}));});
test('combined branch scan parity including inactive ambiguity and removals',()=>{const branch=[...sample(),{type:'custom',customType:ENTRY,data:{id:'a',replacement:'short'}},{type:'custom',customType:BATCH_ENTRY,data:{edits:[{id:'a',replacement:null},{id:'b',replacement:'small'}]}},{id:'r4',type:'message',message:result('c','grep','duplicate')}];const r=scanContextBranch(branch,new Map([['a',[0,1]]]),true);assert.deepEqual(r.edits,readEdits(branch));assert.deepEqual([...r.ambiguous].sort(),['a','c']);assert.equal(scanContextBranch(branch,new Map(),false).edits.size,0);});
test('history search excludes reasoning/tool arguments and is literal',()=>{const b=sample();assert.equal(historySearch(b,'[abc]',0).totalMatches,4);assert.equal(historySearch(b,'REASON_SECRET',0).totalMatches,0);assert.equal(historySearch(b,'private argument',0).totalMatches,0);assert.equal(historySearch(b,'a\nb',0).status,'invalid-query');});
test('history bounds and cancellation',()=>{const r=historySearch([msg('h','user','x'.repeat(100000)+'tail')],'tail',0);assert.equal(r.coverage,'partial');assert.equal(r.totalMatches,0);assert.equal(historySearch(sample(),'abc',0,AbortSignal.abort()).status,'cancelled');});
test('exact prompt cache hit, detects text or registry mutation',()=>{let n=0;const s={promptMode:'minimal',skillMode:'catalog'},b=['<skills>\nfoo: a detailed description here\n</skills>'],skills=[{name:'foo',description:'a detailed description here'}];const go=()=>prepareCached(s,b,skills,()=>{n++;const prepared=prepareCatalog(b,skills);return {prepared,tactics:prepareSelectedTactics(prepared.blocks,s.promptMode),report:{}}});assert.deepEqual(go(),go());assert.equal(n,1);skills[0].description='changed';go();assert.equal(n,2);b[0]+='!';go();assert.equal(n,3);s.promptMode='raw';go();assert.equal(n,4);});
test('cache bounded and switchable, copies aliased host arrays',()=>{const s={promptMode:'normal',skillMode:'full'},b=['original'];const a=prepareCached(s,b,null,()=>({prepared:{blocks:b},tactics:{blocks:b}}));b[0]='modified';assert.equal(a.tactics.blocks[0],'original');assert.equal(promptCacheKey(['x'.repeat(524289)],[], 'normal','full'),null);s.uiPrefs={promptCache:false};prepareCached(s,b,[],()=>({prepared:{blocks:b},tactics:{blocks:b}}));assert.equal(s.promptCache,undefined);});
test('parity with the legacy standalone: profiles, help, history, groups, output, prompts, usage',async t=>{const d=temp(t),p=path.join(d,'baseline.ts');fs.writeFileSync(p,fs.readFileSync(new URL('./fixtures/legacy-standalone.ts',import.meta.url),'utf8')+'\nexport {validateProfile,normalizeUsage,prepareCatalog,prepareSelectedTactics,operationHelp,historySearch,contextGroups,outputDiscovery,usageFrom,resourceLedger};\n');const old=await import(pathToFileURL(p));assert.deepEqual(validateProfile(legacy),old.validateProfile(legacy));for(const u of [undefined,{},usage(),{input:1},{input:0,output:0,cacheRead:0,cacheWrite:0,cost:{total:0}}])assert.deepEqual(normalizeUsage(u),old.normalizeUsage(u));const b=sample();assert.deepEqual(historySearch(b,'[abc]',0),old.historySearch(b,'[abc]',0));const active=b.filter(x=>x.message?.role==='toolResult').map(x=>x.message);const s={active,layout:{messageCount:b.length,positions:new Map(active.map((x,i)=>[x.toolCallId,[i]]))}};assert.deepEqual(contextGroups(s,b,new Map(),'turn',undefined,0),old.contextGroups(s,b,new Map(),'turn',undefined,0));assert.deepEqual(outputDiscovery(s,b,'a',undefined),old.outputDiscovery(s,b,'a',undefined));const ctxHelp=operationHelp('context'),oldCtxHelp=old.operationHelp('context');assert.equal(ctxHelp.topic,oldCtxHelp.topic);assert.deepEqual({...ctxHelp.actions,drop:oldCtxHelp.actions.drop,restore:oldCtxHelp.actions.restore},oldCtxHelp.actions);assert.match(ctxHelp.actions.drop,/ids/);assert.match(ctxHelp.actions.drop,/1–100 exact eligible/);assert.match(ctxHelp.actions.restore,/1–100/);assert.deepEqual(usageFrom(b),old.usageFrom(b));for(const m of ['normal','minimal','freehand','raw']){for(const p of [['base'],['You are a coding agent working in OMP.\nFreehand native-minimal template v30.']])assert.deepEqual(prepareSelectedTactics(p,m),old.prepareSelectedTactics(p,m));}const skills=[{name:'foo',description:'detailed explanation that is long enough to compress '.repeat(12)}];const base=[`<skills>\nfoo: ${skills[0].description.trim()}\n</skills>`];assert.deepEqual(prepareCatalog(base,skills),old.prepareCatalog(base,skills));});
test('headless startup: native selection, no dialogs/widgets, no precompact hook',async t=>{const h=await host(t,{saved:legacy});assert(h.selection.includes('freehand_context'));assert(h.selection.includes('task'));assert.equal(h.events.session_before_compact,undefined);assert.equal(h.status.length,0);await h.run('');assert.equal(h.dialogs.length,0);assert.equal(h.widgets.length,0);assert.match(h.notifications.at(-1).x,/^Freehand 0\.40\.1:/);});
test('duplicate tool fails closed with selection unchanged',async t=>{const h=await host(t,{duplicate:true});assert.equal(h.sets,0);assert(!h.tools.freehand_context);assert.match(h.notifications.at(-1).x,/Duplicate/);});
test('subagent cannot initialize or invoke Freehand',async t=>{const h=await host(t,{defer:true});await h.events.session_start({}, {...h.ctx,agent:{kind:'sub'}});assert(!h.tools.freehand_context);await h.events.session_start({},h.ctx);assert.match(await h.execute({action:'help'},{...h.ctx,agent:{kind:'sub'}}),/disabled/);});
test('native settings apply, no writes or grants, manual reload only',async t=>{const h=await host(t,{native:true,config:{preset:'balanced',telemetryInterval:3,discovery:'discoverable',effortGrant:{modelKey:'test/model',ceiling:'max'}}});assert.equal(h.tools.freehand_context.loadMode,'discoverable');assert.match(await h.run('status'),/prompt=minimal/);assert.match(await h.run('status'),/effort=off/);await h.prep();await h.prep();assert.equal(h.settingsReads,1);assert(!fs.existsSync(h.profilePath));h.setConfig({preset:'raw',telemetry:'manual'});await h.run('settings reload');assert.match(await h.run('status'),/prompt=raw/);assert.equal(h.settingsReads,2);assert.equal(h.tools.freehand_context.loadMode,'discoverable');});
test('unavailable native settings leave inherit stock and reload preserves a session preset',async t=>{const h=await host(t,{native:true,saved:legacy,config:Error('unavailable')});assert.equal(h.tools.freehand_context,undefined);assert.match(await h.run('status'),/stock OMP for this session/);await h.run('preset raw');assert.match(await h.run('status'),/preset=raw;/);await h.run('settings reload');assert.match(await h.run('status'),/preset=raw;/);});
test('unmatched saved model remains off even with native preset',async t=>{const h=await host(t,{native:true,saved:{...legacy,onlyModel:'test/other'},config:{preset:'raw'}});assert(!h.selection.includes('freehand_context'));assert.equal(await h.prep(),undefined);h.ctx.model={...model,id:'other'};assert((await h.prep()).systemPrompt.length>0);assert(h.selection.includes('freehand_context'));});
test('legacy saved exact effort grant cannot cross model boundary',async t=>{const h=await host(t,{saved:{...legacy,effortGrant:{modelKey:'test/model',ceiling:'max'}}});assert.equal(j(await h.execute({action:'effort'})).enabled,true);h.ctx.model={...model,id:'other'};assert.equal(j(await h.execute({action:'effort'})).enabled,false);});
test('UI status deduplicates, clears on shutdown, no duplicate resource scans',async t=>{const h=await host(t,{ui:true,saved:legacy});assert.equal(h.status.length,1);await h.turn();await h.turn();assert.equal(h.status.length,1);assert.equal(h.ledgerReads,0);await h.run('statusbar off');assert.equal(h.status.at(-1).v,undefined);await h.events.session_shutdown({},h.ctx);assert.equal(h.status.at(-1).v,undefined);});
test('UI-only pulse never adds model context and is rate limited',async t=>{const h=await host(t,{ui:true,native:true,config:{preset:'balanced',telemetry:'ui',telemetryInterval:2}});assert.equal(await h.toolResult(),undefined);await h.turn();assert.equal(h.widgets.length,1);await h.turn();assert.equal(h.widgets.length,1);await h.turn();assert.equal(h.widgets.length,2);assert.equal(await h.toolResult(),undefined);assert.equal(j(await h.execute({action:'meter'})).liveUsage.telemetry.mode,'ui');});
test('headless UI-only telemetry does not query ledger or emit widgets',async t=>{const h=await host(t,{native:true,config:{telemetry:'ui'}});await h.turn();await h.turn();assert.equal(h.ledgerReads,0);assert.equal(h.widgets.length,0);assert.equal(await h.toolResult(),undefined);});
test('compact auto telemetry cadence configurable, same-batch dedup',async t=>{const h=await host(t,{native:true,config:{preset:'balanced',telemetryInterval:3}});const r=await Promise.all([h.toolResult(),h.toolResult({toolName:'bash'})]);assert.equal(r[0].additionalContext,r[1].additionalContext);await h.turn();assert.equal(await h.toolResult(),undefined);await h.turn();assert.equal(await h.toolResult(),undefined);await h.turn();assert((await h.toolResult()).additionalContext.includes('observed turns=3'));assert.equal(await h.toolResult({toolName:'read',parentToolCallId:'nested'}),undefined);});
test('no branch reads for help, prompt, skills, breakdown',async t=>{const h=await host(t);await h.prep();const before=h.branchReads;for(const action of ['help','prompt','skills','breakdown','pulse','models','effort'])await h.execute({action});assert.equal(h.branchReads,before);});
test('same prompt produces identical text and cache hit counter',async t=>{const h=await host(t,{saved:legacy});const a=await h.prep(['a']),b=await h.prep(['a']);assert.deepEqual(a,b);let p=j(await h.run('perf'));assert.equal(p.counters.promptHits,1);assert.equal(p.counters.promptMisses,1);await h.prep(['b']);p=j(await h.run('perf'));assert.equal(p.counters.promptMisses,2);});
test('user context edit lifecycle and untouched raw original',async t=>{const h=await host(t);h.observe();const orig=textOf(h.branch[2].message);assert.match(await h.execute({action:'shorten',id:'a',summary:'summary'}),/Saved/);assert(h.observe().messages.find(x=>x.toolCallId==='a').content[0].text.includes('summary'));assert.equal(textOf(h.branch[2].message),orig);assert.match(await h.execute({action:'recall',id:'a'}),/Case \[ABC\]/);await h.execute({action:'restore',id:'a'});assert.equal(h.observe(),undefined);});
test('batch export apply atomic, exact metadata and cleanup',async t=>{const h=await host(t);h.observe();const e=j(await h.execute({action:'transcript_export',ids:['a','b']}));const data=j(fs.readFileSync(e.path));data.results[0].text='short';data.results[1].text=null;fs.writeFileSync(e.path,JSON.stringify(data));const a=j(await h.execute({action:'transcript_apply'}));assert.equal(a.applied,2);assert.equal(readEdits(h.branch).size,2);assert(!fs.existsSync(e.path));await h.execute({action:'restore',ids:['a','b']});assert.equal(readEdits(h.branch).size,0);});
test('batch tampering rejects entire transaction and discards on demand',async t=>{const h=await host(t);h.observe();const e=j(await h.execute({action:'transcript_export',ids:['a','b']}));const data=j(fs.readFileSync(e.path));data.results[0].text='short';data.results[1].id='forged';fs.writeFileSync(e.path,JSON.stringify(data));assert.match(await h.execute({action:'transcript_apply'}),/failed/);assert.equal(readEdits(h.branch).size,0);await h.execute({action:'transcript_discard'});assert(!fs.existsSync(e.path));});
test('duplicate result and non-text edits refused',async t=>{const h=await host(t);h.branch.push({id:'dup',type:'message',message:result('a','read','duplicate')});h.observe();assert.match(await h.execute({action:'shorten',id:'a',summary:'short'}),/unambiguous/);assert.match(await h.execute({action:'recall',id:'a'}),/Ambiguous/);});
test('pause bypasses edits and assistant grant remains off',async t=>{const h=await host(t);h.observe();await h.execute({action:'shorten',id:'a',summary:'summary'});await h.run('edits pause');assert.equal(h.observe(),undefined);assert.match(await h.execute({action:'shorten',id:'b',summary:'short'}),/paused/);await h.run('edits resume');assert(h.observe().messages.find(x=>x.toolCallId==='a').content[0].text.includes('summary'));assert.equal(j(await h.execute({action:'assistant_inspect'})).enabled,false);});
test('effort exact user ceiling and native setter retained',async t=>{const h=await host(t);assert.match(await h.execute({action:'effort',level:'max'}),/off/);await h.run('effort high');assert.equal(j(await h.execute({action:'effort',level:'max'})).changed,false);assert.equal(j(await h.execute({action:'effort',level:'medium'})).changed,true);assert.equal(h.effort,'medium');});
test('native tool narrowing, exact dynamic user grant and revoke',async t=>{const h=await host(t);await h.run('tools bash');assert.deepEqual(h.selection,['bash','task','recall','freehand_context']);await h.run('memory lean');assert.deepEqual(h.selection,['bash','task','freehand_context']);assert.equal(j(await h.execute({action:'tools',id:'read'})).changed,false);await h.run('dynamic allow read');assert.equal(j(await h.execute({action:'tools',id:'read'})).changed,true);assert(h.selection.includes('read'));await h.run('dynamic off');assert(!h.selection.includes('read'));await h.run('tools native');assert(h.selection.includes('task'));});
test('session preset no new permission, native baseline preserved',async t=>{const h=await host(t,{ui:true});await h.run('preset balanced');assert.match(await h.run('status'),/prompt=minimal/);assert.equal(j(await h.execute({action:'effort'})).enabled,false);assert(h.selection.includes('task'));assert(!fs.existsSync(h.profilePath));});
test('native control center selection and cancel',async t=>{const h=await host(t,{ui:true});const notices=h.notifications.length;await h.run('');assert.equal(h.notifications.length,notices);h.queue.push('Change session preset',o=>o.find(x=>x.startsWith('raw — ')));h.confirmQueue.push(false);await h.run('');assert.match(await h.run('status'),/prompt=normal/);h.queue.push('Change session preset',o=>o.find(x=>x.startsWith('raw — ')));h.confirmQueue.push(true);await h.run('');assert.match(await h.run('status'),/prompt=raw/);});
test('effort dialog explicit consent',async t=>{const h=await host(t,{ui:true});h.queue.push('Effort grant','max');h.confirmQueue.push(false);await h.run('configure');assert.equal(j(await h.execute({action:'effort'})).enabled,false);h.queue.push('Effort grant','max');h.confirmQueue.push(true);await h.run('configure');assert.equal(j(await h.execute({action:'effort'})).enabled,true);});
test('session configure shows what each value does',async t=>{const h=await host(t,{ui:true});h.queue.push('Prompt style',o=>o.find(x=>x.startsWith('raw — ')));await h.run('configure');const pick=h.dialogs.at(-1);assert.match(pick.title,/^Prompt style — How Freehand changes OMP's system prompt/);assert(pick.options.includes('minimal — One tactics paragraph replaced'));assert(pick.options.includes('descriptive — Short runtime description replaces the prompt'));assert.match(await h.run('status'),/prompt=raw/);h.queue.push('Context editing',o=>o.find(x=>x.startsWith('pause — ')));await h.run('configure');assert(h.dialogs.at(-1).options.includes('resume — Apply saved edits'));assert.match(await h.run('status'),/overlay=paused/);});
test('context explorer browse and confirmed exact restoration',async t=>{const h=await host(t,{ui:true});h.observe();await h.execute({action:'shorten',id:'a',summary:'summary'});h.observe();h.queue.push('Group by batch',0,0);await h.run('explore');assert.match(h.notifications.at(-1).x,/Recorded original/);h.queue.push('Restore saved overlay',0);h.confirmQueue.push(false);await h.run('explore');assert.equal(readEdits(h.branch).size,1);h.queue.push('Restore saved overlay',0);h.confirmQueue.push(true);await h.run('explore');assert.equal(readEdits(h.branch).size,0);});
test('statusbar sanitizes control characters and user-specific model grant',()=>{assert.equal(safeText('\x1b[1mfoo\x07'), '[1mfoo');assert.equal(statusLine({profile:'context',promptMode:'minimal',effortGrant:{modelKey:'a/b',ceiling:'max'}},'c/d'),'FH: minimal');});
test('native settings status is read-only and avoids unverified deep-link methods',async t=>{const h=await host(t,{ui:true,native:true,config:{preset:'balanced'}});let called=0;h.ctx.ui.openPluginSettings=async()=>{called++;throw Error('unverified API')};const st=j(await h.run('settings status'));assert.equal(st.settings.preferences.preset,'balanced');assert.equal(st.live.prompt,'minimal');assert.match(await h.run('status'),/prompt=minimal/);assert.equal(called,0);assert.equal(h.dialogs.length,0);assert.equal(h.writes.length,0);assert.equal(h.settingsReads,1);});
test('profile save refuses unavailable scope instead of global fallback',async t=>{const h=await host(t,{noScope:true});assert.match(await h.run('profile save'),/refusing to write/);assert(!fs.existsSync(h.profilePath));});
test('native ledger unknown and recursive missing usage not treated as zero',()=>{assert.equal(resourceLedger({sessionManager:{}}).status,'unavailable');assert.equal(usageFrom([msg('a','assistant',[],{usage:{input:0,output:0}})]).reportedCostUSD,null);assert.equal(treeResources({agent:{kind:'main'},sessionManager:{}}).status,'unavailable');});
test('standalone bundle and core both leave an unassigned native inherit session on stock OMP',async t=>{const {buildStandalone}=await import('../scripts/build-standalone.mjs');const standalone=(await import(pathToFileURL(buildStandalone(path.join(temp(t),'omp-freehand.ts'))).href)).default;for(const factory of [standalone,freehand]){const h=await host(t,{factory,native:true,config:{preset:'inherit'}});assert.equal(h.tools.freehand_context,undefined);assert.equal(h.sets,0);assert.deepEqual(await h.prep(['base']),undefined);assert.match(await h.run('status'),/stock OMP for this session/);}});
test('plugin entrypoint src/index.ts wires native settings mode',async t=>{const events={},tools={},commands={};let active=['read','bash'];const pi={zod:z,on:(n,f)=>events[n]=f,registerTool:d=>tools[d.name]=d,registerCommand:(n,d)=>commands[n]=d,getActiveTools:()=>active.slice(),getAllTools:()=>active.map(name=>({name})),setActiveTools:async a=>{active=a.slice()},getThinkingLevel:()=>'high',setThinkingLevel:()=>{},appendEntry:async()=>{}};plugin(pi);assert.equal(typeof events.session_start,'function');assert.equal(typeof commands.freehand?.handler,'function');});
test('adaptive telemetry and pressureThreshold validation and effectiveUi',()=>{const ok=validateNativePreferences({telemetry:'adaptive',pressureThreshold:75});assert.equal(ok.status,'native');assert.deepEqual(ok.ignored,[]);assert.equal(effectiveUi(ok.preferences).adaptiveTelemetry,true);assert.equal(effectiveUi(ok.preferences).uiTelemetry,false);assert.equal(effectiveUi(ok.preferences).pressureThreshold,75);assert.equal(mergePreferences(legacy,false,ok.preferences).autoTelemetry,false);assert.equal(validateNativePreferences({pressureThreshold:0}).ignored.length,0);assert.equal(validateNativePreferences({pressureThreshold:95}).ignored.length,0);assert.deepEqual(validateNativePreferences({pressureThreshold:-1}).ignored,['pressureThreshold']);assert.deepEqual(validateNativePreferences({pressureThreshold:96}).ignored,['pressureThreshold']);});
test('headless RPC safety without ctx.ui or waitForIdle and Tern agent_view_changed',async t=>{const h=await host(t,{ui:true});const cap=compatibility(h.pi,h.ctx);assert.equal(cap.notify,true);assert.equal(cap.waitForIdle,true);assert.equal(cap.agentViewEvents,true);h.events.agent_view_changed({agentId:'sub-1'},h.ctx);assert.equal(h.status.at(-1).v,undefined);h.events.agent_view_changed({},h.ctx);assert.match(h.status.at(-1).v,/^FH:/);const bareCtx={...h.ctx,hasUI:false,ui:undefined,waitForIdle:undefined};assert.doesNotThrow(()=>notifyUI(bareCtx,'ok','info'));await assert.doesNotReject(async()=>{await h.commands.freehand.handler('status',bareCtx);await h.commands.freehand.handler('telemetry adaptive',bareCtx);await h.commands.freehand.handler('perf',bareCtx);await h.events.turn_end({message:{role:'assistant',usage:usage()}},bareCtx);});});
test('intervention settings reader handles unset, safe tokens, malformed values, and errors',()=>{const handles={
  'advisor.enabled':{provenance:()=>'project',get:()=>true},
  'advisor.reviewMode':{provenance:()=>'default',get:()=>null},
  'advisor.continueSeverity':{provenance:()=>'global',get:()=>'anthropic/claude-sonnet:4'},
  'todo.reminders':{provenance:()=>'env',get:()=>'bad\nsecret value'},
  'todo.midRunNudges':{provenance:()=>'overlay',get:()=>{throw Error('boom');}},
  'ttsr.enabled':{get:'not-a-fn'}
};const out=readInterventionSettings({},id=>handles[id]);assert.deepEqual(out['advisor.enabled'],{status:'read',value:true,provenance:'project'});assert.deepEqual(out['advisor.reviewMode'],{status:'unset',provenance:'default'});assert.deepEqual(out['advisor.continueSeverity'],{status:'read',value:'anthropic/claude-sonnet:4',provenance:'global'});assert.deepEqual(out['todo.reminders'],{status:'unavailable',provenance:'env'});assert.deepEqual(out['todo.midRunNudges'],{status:'unavailable',provenance:'overlay'});assert.deepEqual(out['ttsr.enabled'],{status:'unavailable'});assert.deepEqual(out['ratchet.enabled'],{status:'unknown-setting'});});
test('treeResources skips non-object JSONL lines without crashing or inventing usage',t=>{const d=temp(t),rootFile=path.join(d,'root.jsonl'),childDir=path.join(d,'root');fs.mkdirSync(childDir);fs.writeFileSync(path.join(childDir,'bad.jsonl'),'null\n123\n[]\n');const r=treeResources({agent:{kind:'main'},sessionManager:{getSessionId:()=>'root',getSessionFile:()=>rootFile,getHeader:()=>({type:'session',id:'root'}),getEntries:()=>[{id:'e1',type:'message',message:{role:'assistant',content:[]}}]}});assert.equal(r.status,'no-recorded-task-calls');assert.equal(r.diagnostics.skippedFiles,1);assert.equal(r.ownAndAuxiliary.calls,1);assert.equal(r.ownAndAuxiliary.unknownCalls,1);assert.equal(r.ownAndAuxiliary.reportedCostUSD,null);});
test('adaptive telemetry alerts on pressure and cold-cache model switch, dedups batch, and clears after batch drop',async t=>{
  const h=await host(t,{native:true,config:{telemetry:'adaptive',pressureThreshold:60}});
  h.branch.push({id:'r4',type:'message',message:result('big1','read','X'.repeat(5000))},{id:'r5',type:'message',message:result('big2','bash','Y'.repeat(4500))});
  h.observe();
  h.ctx.getContextUsage=()=>({tokens:2000,contextWindow:10000});
  assert.equal(await h.events.tool_result({toolName:'read'},h.ctx),undefined);
  h.ctx.getContextUsage=()=>({tokens:6500,contextWindow:10000});
  const p1=await h.events.tool_result({toolName:'read'},h.ctx);
  const p2=await h.events.tool_result({toolName:'bash'},h.ctx);
  assert.match(p1.additionalContext,/Reclaimable≈/);
  assert.match(p1.additionalContext,/big1\(read:5000\)/);
  assert.match(p1.additionalContext,/big2\(bash:4500\)/);
  assert.match(p1.additionalContext,/freehand_context\(action="inspect"\)/);
  assert(p1.additionalContext.includes('action="drop"'));
  assert.equal(p2.additionalContext,p1.additionalContext);
  assert.match(await h.run('status'),/telemetry=adaptive/);
  assert.match(await h.run('status'),/preparedBatches=1/);
  await h.events.turn_end({message:{role:'assistant',usage:usage()}},h.ctx);
  assert.equal(await h.events.tool_result({toolName:'read'},h.ctx),undefined);
  h.ctx.getContextUsage=()=>({tokens:1500,contextWindow:10000});
  await h.prep(['base']);
  h.ctx.model={...model,id:'other-model'};
  await h.prep(['base']);
  const cold=await h.events.tool_result({toolName:'read'},h.ctx);
  assert.match(cold.additionalContext,/cold cache after model switch/);
  const dropMsg=await h.execute({action:'drop',ids:['big1','big2']});
  assert.match(dropMsg,/Dropped 2 results/);
  h.ctx.getContextUsage=()=>({tokens:7500,contextWindow:10000});
  await h.events.turn_end({message:{role:'assistant',usage:usage()}},h.ctx);
  assert.equal(await h.events.tool_result({toolName:'read'},h.ctx),undefined);
  const recText=await h.execute({action:'recall',id:'big1'});
  assert.match(recText,/X{50}/);
});
test('guided, auto and manual deliveries share one context read and reclaimable scan', async t => {
  const delivery = async (config, usage, cold = false) => {
    const h = await host(t, {native:true, config});
    let scans = 0;
    const bigText = 'X'.repeat(40000);
    const block = {type:'text', get text() { scans++; return bigText; }};
    h.branch.push({id:'r4', type:'message', message:{role:'toolResult', toolCallId:'big1', toolName:'read', content:[block]}});
    h.observe();
    if (cold) {
      await h.prep(['base']);
      h.ctx.model = {...model, id:'other-model'};
      await h.prep(['base']);
    }
    let reads = 0;
    h.ctx.getContextUsage = () => { reads++; return usage; };
    scans = 0;
    const out = await h.events.tool_result({toolName:'read'}, h.ctx);
    return {h, out, reads:() => reads, scans:() => scans};
  };
  const pressure = {percent:80, tokens:8000, contextWindow:10000};
  for (const config of [{preset:'guided'}, {preset:'balanced'}]) {
    const {h, out, reads, scans} = await delivery(config, pressure);
    assert.equal(reads(), 1);
    assert.equal(scans(), 1);
    assert.equal(out.additionalContext.split('Reclaimable≈').length, 2);
    assert(!out.additionalContext.includes('[Freehand context]'));
    const sibling = await h.events.tool_result({toolName:'bash'}, h.ctx);
    assert.equal(sibling.additionalContext, out.additionalContext);
    assert.equal(reads(), 1);
    assert.equal(scans(), 1);
  }
  const manual = await delivery({preset:'balanced', telemetry:'manual'}, pressure);
  assert.equal(manual.reads(), 1);
  assert.equal(manual.scans(), 1);
  assert.match(manual.out.additionalContext, /\[Freehand context\]/);
  assert(!manual.out.additionalContext.includes('Reclaimable≈'));
  assert(!manual.out.additionalContext.includes('Candidates:'));
  const coldGuided = await delivery({preset:'guided'}, {percent:10, tokens:1000, contextWindow:10000}, true);
  assert.equal(coldGuided.reads(), 1);
  assert.equal(coldGuided.scans(), 1);
  assert.match(coldGuided.out.additionalContext, /cold cache after model switch/);
  assert(!coldGuided.out.additionalContext.includes('[Freehand context]'));
});
test('batch drop applies every applicable id once, reports skips by reason, and accepts up to 100 ids',async t=>{
  const h=await host(t);h.observe();
  const insp=j(await h.execute({action:'inspect'}));
  assert.equal(insp.reclaimable.eligibleCount,3);
  assert.equal(insp.reclaimable.top[0].id,'b');
  assert.match(await h.execute({action:'drop',id:'a',ids:['b']}),/not both/);
  assert.match(await h.execute({action:'drop',ids:['a','a']}),/distinct/);
  assert.match(await h.execute({action:'drop',ids:['assistant:msg1:'+'a'.repeat(64)]}),/Assistant/);
  assert.match(await h.execute({action:'drop',ids:['missing']}),/not eligible/);
  assert.equal(readEdits(h.branch).size,0,'nothing applicable appends nothing');
  assert.match(await h.execute({action:'drop',ids:['a','missing']}),/^Dropped 1 result \(≈\d+ tokens\); skipped 1: 1 not eligible\.$/);
  assert.equal(readEdits(h.branch).size,1);
  assert.match(await h.execute({action:'drop',ids:['a','b']}),/^Dropped 1 result \(≈\d+ tokens\); skipped 1: 1 already edited\.$/);
  assert.equal(readEdits(h.branch).size,2);
  assert.match(await h.execute({action:'drop',ids:Array.from({length:101},(_,i)=>`x${i}`)}),/1–100 distinct/);
  assert.match(await h.execute({action:'drop',ids:Array.from({length:100},(_,i)=>`missing${i}`)}),/^Nothing dropped; skipped 100: 100 not eligible\.$/);
  assert.match(await h.execute({action:'drop',ids:['c',...Array.from({length:99},(_,i)=>`missing${i}`)]}),/^Dropped 1 result \(≈\d+ tokens\); skipped 99: 99 not eligible\.$/);
  assert.equal(readEdits(h.branch).size,3);
});
test('cleanup opportunity episodes dedup per backlog, survive read-only calls and failed drops, and reopen after resolution', async t => {
  const h = await host(t, {native:true, config:{telemetry:'adaptive',pressureThreshold:50}});
  h.observe();
  h.ctx.getContextUsage = () => ({percent:20,tokens:2000,contextWindow:10000});
  const pulseReads = h.branchReads;
  const quiet = await h.execute({action:'pulse'});
  assert.equal(h.branchReads, pulseReads);
  assert.match(quiet, /Estimates\/partial ledger\./);
  assert(!quiet.includes('Candidates:'));
  assert(!quiet.includes('freehand_context(action="inspect")'));
  let p = j(await h.run('perf'));
  assert.equal(p.counters.actions.pulse, 1);
  assert(p.usageSummary.reclaimableChars > 0 && p.usageSummary.reclaimableChars < 2000);
  assert.equal(p.usageSummary.missedOpportunities, 0);
  assert.equal(p.usageSummary.cleanupOpportunityOpen, false);

  h.branch.push({id:'r4',type:'message',message:result('huge','read','Z'.repeat(6000))});
  h.observe();
  h.ctx.getContextUsage = () => ({percent:62,tokens:6200,contextWindow:10000});
  const turnReads = h.branchReads;
  await h.turn();
  assert.equal(h.branchReads, turnReads);
  const perfReads = h.branchReads;
  p = j(await h.run('perf'));
  assert.equal(h.branchReads, perfReads);
  assert.equal(p.counters.peakContextPercent, 62);
  assert(p.counters.peakReclaimableChars >= 6000);
  assert.equal(p.usageSummary.missedOpportunities, 1);
  assert.equal(p.usageSummary.cleanupOpportunityOpen, true);

  const repeatReads = h.branchReads;
  await h.turn();
  h.events.auto_compaction_start({}, h.ctx);
  assert.equal(h.branchReads, repeatReads);
  p = j(await h.run('perf'));
  assert.equal(p.usageSummary.missedOpportunities, 1);
  assert.equal(p.usageSummary.cleanupOpportunityOpen, true);

  assert.match(await h.execute({action:'drop',ids:['missing']}), /not eligible/);
  p = j(await h.run('perf'));
  assert.equal(p.usageSummary.missedOpportunities, 1);
  assert.equal(p.usageSummary.cleanupOpportunityOpen, true);
  assert(p.usageSummary.reclaimableChars >= 6000);

  assert.match(await h.execute({action:'drop',ids:['huge']}), /Dropped 1/);
  p = j(await h.run('perf'));
  assert(p.usageSummary.reclaimableChars < 2000);
  const closeReads = h.branchReads;
  await h.turn();
  assert.equal(h.branchReads, closeReads);
  p = j(await h.run('perf'));
  assert.equal(p.usageSummary.missedOpportunities, 1);
  assert.equal(p.usageSummary.cleanupOpportunityOpen, false);

  h.branch.push({id:'r5',type:'message',message:result('fresh','bash','Q'.repeat(7000))});
  h.observe();
  const secondReads = h.branchReads;
  await h.turn();
  assert.equal(h.branchReads, secondReads);
  p = j(await h.run('perf'));
  assert.equal(p.usageSummary.missedOpportunities, 2);
  assert.equal(p.usageSummary.cleanupOpportunityOpen, true);
  assert(p.usageSummary.totalCalls >= 3);
  assert(p.usageSummary.reclaimableChars >= 7000);
});
test('paused context editing exposes no candidates and emits no adaptive pulse or missed episode', async t => {
  const h = await host(t, {native:true, config:{telemetry:'adaptive',pressureThreshold:50}});
  await h.run('edits pause');
  h.branch.push({id:'r4',type:'message',message:result('huge','read','Z'.repeat(6000))});
  h.observe();
  h.ctx.getContextUsage = () => ({percent:80,tokens:8000,contextWindow:10000});
  assert.equal(await h.events.tool_result({toolName:'read'}, h.ctx), undefined);
  const pulse = await h.execute({action:'pulse'});
  assert.match(pulse, /Estimates\/partial ledger\./);
  assert(!pulse.includes('Reclaimable≈'));
  assert(!pulse.includes('Candidates:'));
  assert(!pulse.includes('freehand_context(action="inspect")'));
  const insp = j(await h.execute({action:'inspect'}));
  assert.equal(insp.contextEdits.mode, 'paused');
  assert.deepEqual(insp.reclaimable, {eligibleCount:0,reclaimableChars:0,reclaimableTokens:0,tailTokens:null,top:[],economics:null});
  await h.turn();
  h.events.auto_compaction_start({}, h.ctx);
  const p = j(await h.run('perf'));
  assert.equal(p.usageSummary.reclaimableChars, 0);
  assert.equal(p.usageSummary.missedOpportunities, 0);
  assert.equal(p.usageSummary.cleanupOpportunityOpen, false);
});
test('cold-only cleanup episode counts once at low pressure and compaction does not duplicate it', async t => {
  const h = await host(t, {native:true, config:{telemetry:'adaptive',pressureThreshold:60}});
  h.branch.push({id:'r4',type:'message',message:result('big1','read','X'.repeat(5000))},{id:'r5',type:'message',message:result('big2','bash','Y'.repeat(4500))});
  h.observe();
  h.ctx.getContextUsage = () => ({percent:10,tokens:1000,contextWindow:10000});
  await h.prep(['base']);
  h.ctx.model = {...model,id:'other-model'};
  await h.prep(['base']);
  const reads = h.branchReads;
  await h.turn();
  h.events.auto_compaction_start({}, h.ctx);
  assert.equal(h.branchReads, reads);
  const p = j(await h.run('perf'));
  assert.equal(p.counters.peakContextPercent, 10);
  assert(p.counters.peakReclaimableChars >= 8000);
  assert.equal(p.usageSummary.missedOpportunities, 1);
  assert.equal(p.usageSummary.cleanupOpportunityOpen, true);
});
test('settings editor accepts confirmation, writes one exact value, and reloads before status', async t => {
  const h = await host(t, {ui:true, form:false, native:true, config:{preset:'native'}});
  assert.equal(h.settingsReads, 1);
  assert.match(await h.run('status'), /prompt=normal/);
  h.queue.push(options => options.find(option => option.startsWith('All settings')), options => options.find(option => option.startsWith('Preset · ')), options => options.find(option => option.startsWith('balanced — ')));
  h.confirmQueue.push(true);
  const message = await h.run('settings advanced');
  assert.equal(h.dialogs[0].title, 'Freehand · Edit saved features');
  assert.equal(h.dialogs[1].title, 'Freehand · All settings');
  assert(h.dialogs[1].options.includes('Preset · Native'));
  assert.match(h.dialogs[2].title, /^Freehand · Preset — The global Preset is built-in only/);
  assert(h.dialogs[2].options.some(option=>option.startsWith('stock —')));
  assert(h.dialogs[2].options.some(option=>option.startsWith('balanced —')));
  assert.equal(h.dialogs[3].title, 'Save Freehand plugin setting');
  assert.deepEqual(h.writes, [{name:'omp-freehand', cwd:h.dir, key:'preset', value:'balanced'}]);
  assert.equal(h.config.preset, 'balanced');
  assert.equal(h.settingsReads, 3);
  assert.match(message, /Saved preset = balanced/);
  assert.match(message, /Saved\/native preferences applied/);
  assert.match(await h.run('status'), /prompt=minimal/);
  const snapshot = j(await h.run('settings status'));
  assert.equal(snapshot.settings.preferences.preset, 'balanced');
  assert.equal(snapshot.live.prompt, 'minimal');
});

test('settings editor decline writes nothing and keeps live and cached settings', async t => {
  const h = await host(t, {ui:true, form:false, native:true, config:{preset:'native'}});
  h.queue.push(options => options.find(option => option.startsWith('All settings')), options => options.find(option => option.startsWith('Prompt style · ')), options => options.find(option => option.startsWith('raw — ')));
  h.confirmQueue.push(false);
  await h.run('settings advanced');
  assert.equal(h.writes.length, 0);
  assert.deepEqual(h.config, {preset:'native'});
  assert.equal(h.settingsReads, 2);
  assert.equal(h.dialogs[3].title, 'Save Freehand plugin setting');
  assert.match(await h.run('status'), /prompt=normal/);
  assert.equal(j(await h.run('settings status')).live.prompt, 'normal');
});

test('settings writer failure warns and never applies or reloads', async t => {
  const attempts = [];
  const h = await host(t, {ui:true, form:false, native:true, config:{preset:'native'}, writeSetting:async (name,cwd,key,value) => {
    attempts.push({name,cwd,key,value});
    throw new Error('disk full');
  }});
  h.queue.push(options => options.find(option => option.startsWith('All settings')), options => options.find(option => option.startsWith('Preset · ')), options => options.find(option => option.startsWith('balanced — ')));
  h.confirmQueue.push(true);
  const message = await h.run('settings advanced');
  assert.deepEqual(attempts, [{name:'omp-freehand', cwd:h.dir, key:'preset', value:'balanced'}]);
  assert.equal(h.writes.length, 0);
  assert.equal(h.config.preset, 'native');
  assert.equal(h.settingsReads, 2);
  assert.match(message, /could not save preset/i);
  assert.match(message, /disk full/);
  assert.match(await h.run('status'), /prompt=normal/);
  assert.equal(j(await h.run('settings status')).settings.preferences.preset, 'native');
});

test('guided setup previews a goal and trials it only after confirmation, with saved settings untouched', async t => {
  const config={preset:'freehand',promptMode:'freehand',toolProfile:'hybrid'};
  const h=await host(t,{native:true,ui:true,config});
  const explanation=await h.run('explain');
  assert.match(explanation,/global/i);
  assert.match(explanation,/hybrid/i);
  assert.match(explanation,/prompt/i);
  const pickShell=options=>options.find(option=>/freehand/i.test(option)&&/shell|bash/i.test(option));
  h.queue.push(pickShell);
  h.confirmQueue.push(false);
  await h.run('guide');
  assert.match(await h.run('status'),/presetSource=global; prompt=freehand/);
  h.queue.push(options=>options.find(option=>option.startsWith('Try a preset for this session')),pickShell);
  h.confirmQueue.push(true);
  await h.run('settings');
  assert.match(await h.run('status'),/presetSource=session; prompt=descriptive/);
  assert.deepEqual(h.selection,['bash','task']);
  assert.deepEqual(h.writes,[]);
  assert.deepEqual(h.config,config);
  await h.run('preset auto');
  assert.match(await h.run('status'),/presetSource=global; prompt=freehand/);
});

test('headless explanation reports stock without opening UI or changing tools', async t => {
  const h=await host(t,{native:true,config:{preset:'stock'}});
  const original=h.selection.slice();
  assert.match(await h.run('explain'),/stock/i);
  await h.run('guide');
  assert.equal(h.dialogs.length,0);
  assert.deepEqual(h.selection,original);
  assert.deepEqual(h.writes,[]);
});

test('headless settings falls back to read-only diagnostics', async t => {
  const h = await host(t, {native:true, config:{promptMode:'raw', telemetryInterval:3}});
  const snapshot = j(await h.run('settings'));
  assert.equal(snapshot.settings.preferences.promptMode, 'raw');
  assert.equal(snapshot.live.prompt, 'raw');
  assert.equal(snapshot.live.interval, 3);
  assert.match(snapshot.note, /\/freehand opens the settings workspace.*\/freehand explain shows the active settings/);
  assert.equal(h.dialogs.length, 0);
  assert.equal(h.writes.length, 0);
  assert.equal(h.settingsReads, 1);
});

test('numeric settings accept integer boundaries through native input', async t => {
  const h = await host(t, {ui:true, form:false, native:true, config:{telemetryInterval:8, pressureThreshold:60}});
  const picks = [['telemetryInterval','1'], ['telemetryInterval','128'], ['pressureThreshold','0'], ['pressureThreshold','95']];
  for (const [field, value] of picks) {
    h.queue.push(options => options.find(option => option.startsWith('All settings')), options => options.find(option => option.startsWith(({telemetryInterval:'Pulse interval',pressureThreshold:'Pressure threshold'})[field] + ' · ')), value);
    h.confirmQueue.push(true);
    await h.run('settings advanced');
  }
  assert.deepEqual(h.writes.map(write => [write.key, write.value]), picks.map(([key,value]) => [key, Number(value)]));
  assert.equal(h.config.telemetryInterval, 128);
  assert.equal(h.config.pressureThreshold, 95);
  const live = j(await h.run('settings status')).live;
  assert.equal(live.interval, 128);
  assert.equal(live.pressureThreshold, 95);
});

test('numeric settings reject non-integer and out-of-range input without writing', async t => {
  const h = await host(t, {ui:true, form:false, native:true, config:{telemetryInterval:8, pressureThreshold:60}});
  const rejected = [['telemetryInterval','0'], ['telemetryInterval','129'], ['telemetryInterval','2.5'], ['pressureThreshold','-1'], ['pressureThreshold','96'], ['pressureThreshold','2.5'], ['telemetryInterval','abc']];
  for (const [field, value] of rejected) {
    h.queue.push(options => options.find(option => option.startsWith('All settings')), options => options.find(option => option.startsWith(({telemetryInterval:'Pulse interval',pressureThreshold:'Pressure threshold'})[field] + ' · ')), value);
    await h.run('settings advanced');
  }
  assert.equal(h.writes.length, 0);
  assert.deepEqual(h.config, {telemetryInterval:8, pressureThreshold:60});
  const live = j(await h.run('settings status')).live;
  assert.equal(live.interval, 8);
  assert.equal(live.pressureThreshold, 60);
});

test('writeNativeSetting rejects invalid enum and unknown key before the injected writer', async () => {
  let calls = 0;
  const writer = async () => { calls++; };
  await assert.rejects(async () => writeNativeSetting(process.cwd(), 'preset', 'bogus', writer));
  await assert.rejects(async () => writeNativeSetting(process.cwd(), 'unknownSetting', 1, writer));
  await assert.rejects(async () => writeNativeSetting(process.cwd(), 'telemetryInterval', 2.5, writer));
  assert.equal(calls, 0);
  let args;
  await writeNativeSetting(process.cwd(), 'preset', 'balanced', async (...values) => { args = values; });
  assert.deepEqual(args, ['omp-freehand', process.cwd(), 'preset', 'balanced']);
});

test('settings apply warns when reread value is masked by a project override', async t => {
  const writes = [];
  const h = await host(t, {ui:true, form:false, native:true, config:{preset:'native'}, writeSetting:async (name,cwd,key,value) => {
    writes.push({name,cwd,key,value});
  }});
  h.queue.push(options => options.find(option => option.startsWith('All settings')), options => options.find(option => option.startsWith('Preset · ')), options => options.find(option => option.startsWith('balanced — ')));
  h.confirmQueue.push(true);
  const message = await h.run('settings advanced');
  assert.deepEqual(writes, [{name:'omp-freehand', cwd:h.dir, key:'preset', value:'balanced'}]);
  assert.match(message, /Saved preset = balanced/);
  assert.match(message, /Effective preset is still native; check project overrides/);
  assert.equal(h.settingsReads, 3);
  assert.match(await h.run('status'), /prompt=normal/);
});

test('native settings form lists every schema field, current values, and all preset choices', async t => {
  const config = {preset:'native', telemetry:'ui', telemetryInterval:3, statusIndicator:false, discovery:'discoverable'};
  const h = await host(t, {ui:true, native:true, config});
  h.formQueue.push(() => undefined);
  h.queue.push(options => options.find(option => option.startsWith('Advanced —')),options=>options.find(option=>option.startsWith('All settings')));
  await h.run('settings');
  assert.equal(h.forms.length, 1);
  assertNativeForm(h.forms[0].html, config);
  assert.equal(h.writes.length, 0);
  assert.equal(h.confirmQueue.length, 0);
  assert.equal(h.settingsReads, 2);
  assert.equal(h.dialogs.length, 2);
});

test('native settings form saves one changed field after one exact confirmation', async t => {
  const h = await host(t, {ui:true, native:true, config:{preset:'inherit'}});
  h.formQueue.push({data:{preset:'balanced'}});
  h.confirmQueue.push(true);
  h.queue.push(options => options.find(option => option.startsWith('All settings')));
  const message = await h.run('settings advanced');
  assert.equal(h.forms.length, 1);
  assert.deepEqual(h.writes, [{name:'omp-freehand', cwd:h.dir, key:'preset', value:'balanced'}]);
  assert.equal(h.config.preset, 'balanced');
  assert.equal(h.settingsReads, 3);
  const confirms = h.dialogs.filter(dialog => dialog.title.startsWith('Save Freehand plugin setting'));
  assert.equal(confirms.length, 1);
  assert.equal(confirms[0].title, 'Save Freehand plugin setting');
  assert.equal(confirms[0].message, `Save to your OMP user preferences for omp-freehand?\n\nPreset: Inherit → Balanced\n${DETAIL('preset','balanced')}\n\nReloading replaces session-only Freehand changes; discovery changes require restart.`);
  assert.match(message, /Saved preset = balanced/);
  assert.match(await h.run('status'), /prompt=minimal/);
});

test('native settings form cancellation and unchanged submissions write nothing', async t => {
  const h = await host(t, {ui:true, native:true, config:{preset:'inherit', telemetryInterval:8}});
  h.formQueue.push(undefined);
  h.queue.push(options => options.find(option => option.startsWith('All settings')));
  await h.run('settings advanced');
  h.formQueue.push({data:{preset:'balanced'}, timedOut:true});
  h.queue.push(options => options.find(option => option.startsWith('All settings')));
  await h.run('settings advanced');
  h.formQueue.push({data:{preset:'inherit', telemetryInterval:8}});
  h.queue.push(options => options.find(option => option.startsWith('All settings')));
  await h.run('settings advanced');
  assert.equal(h.forms.length, 3);
  assert.equal(h.writes.length, 0);
  assert.equal(h.dialogs.length, 3);
  assert.equal(h.confirmQueue.length, 0);
  assert.equal(h.settingsReads, 4);
  assert.deepEqual(h.config, {preset:'inherit', telemetryInterval:8});
  assert.match(await h.run('status'), /prompt=normal/);
});

test('a section form treats blank number inputs as unchanged and saves the edited field', async t => {
  const h = await host(t, {ui:true, native:true, config:{telemetryInterval:12}});
  h.formQueue.push({data:{telemetry:'ui', telemetryInterval:'', pressureThreshold:'  '}});
  h.confirmQueue.push(true);
  h.queue.push(options => options.find(option => option.startsWith('Telemetry & display')));
  await h.run('settings advanced');
  assert.deepEqual(h.writes.map(({key,value}) => [key, value]), [['telemetry', 'ui']]);
  assert.equal(h.config.telemetryInterval, 12);
  assert.doesNotMatch(h.forms[0].html, /name="preset"/);
  assert.match(h.forms[0].html, /name="telemetryInterval"/);
});

test('native settings form rejects every change when one companion field is invalid', async t => {
  const h = await host(t, {ui:true, native:true, config:{preset:'inherit', telemetryInterval:8}});
  h.formQueue.push({data:{preset:'balanced', telemetryInterval:129}});
  h.queue.push(options => options.find(option => option.startsWith('All settings')));
  const message = await h.run('settings advanced');
  h.formQueue.push({data:{preset:'bogus', telemetryInterval:3}});
  h.queue.push(options => options.find(option => option.startsWith('All settings')));
  await h.run('settings advanced');
  assert.equal(h.forms.length, 2);
  assert.equal(h.writes.length, 0);
  assert.equal(h.dialogs.length, 2);
  assert.equal(h.settingsReads, 3);
  assert.deepEqual(h.config, {preset:'inherit', telemetryInterval:8});
  assert.match(await h.run('status'), /prompt=normal/);
});

test('native settings form saves multiple valid values in schema order and reloads', async t => {
  const h = await host(t, {ui:true, native:true, config:{preset:'inherit', telemetryInterval:8}});
  h.formQueue.push({data:{telemetryInterval:3, telemetry:'ui', preset:'balanced'}});
  h.confirmQueue.push(true);
  h.queue.push(options => options.find(option => option.startsWith('All settings')));
  const message = await h.run('settings advanced');
  assert.deepEqual(h.writes.map(({key,value}) => [key, value]), [['preset', 'balanced'], ['telemetry', 'ui'], ['telemetryInterval', 3]]);
  assert.equal(h.config.preset, 'balanced');
  assert.equal(h.config.telemetry, 'ui');
  assert.equal(h.config.telemetryInterval, 3);
  assert.equal(h.settingsReads, 3);
  const confirms = h.dialogs.filter(dialog => dialog.title.startsWith('Save Freehand plugin setting'));
  assert.equal(confirms.length, 1);
  assert.equal(confirms[0].title, 'Save Freehand plugin settings');
  assert.equal(confirms[0].message, `Save to your OMP user preferences for omp-freehand?\n\nPreset: Inherit → Balanced\n${DETAIL('preset','balanced')}\nTelemetry: Inherit → UI only\n${DETAIL('telemetry','ui')}\nPulse interval: 8 → 3\n${DETAIL('telemetryInterval',3)}\n\nReloading replaces session-only Freehand changes; discovery changes require restart.`);
  assert.match(message, /Saved preset = balanced, telemetry = ui, telemetryInterval = 3/);
  assert.match(message, /Saved\/native preferences applied/);
  const snapshot = j(await h.run('settings status'));
  assert.equal(snapshot.settings.preferences.preset, 'balanced');
  assert.equal(snapshot.settings.preferences.telemetry, 'ui');
  assert.equal(snapshot.settings.preferences.telemetryInterval, 3);
  assert.equal(snapshot.live.prompt, 'minimal');
  assert.equal(snapshot.live.interval, 3);
});

test('native settings confirmation keeps non-default previous values exact', async t => {
  const h = await host(t, {ui:true, native:true, config:{preset:'balanced', telemetry:'manual', telemetryInterval:12}});
  h.formQueue.push({data:{preset:'inherit', telemetry:'inherit', telemetryInterval:8}});
  h.confirmQueue.push(true);
  h.queue.push(options => options.find(option => option.startsWith('All settings')));
  await h.run('settings advanced');
  const confirms = h.dialogs.filter(dialog => dialog.title.startsWith('Save Freehand plugin setting'));
  assert.equal(confirms.length, 1);
  assert.equal(confirms[0].title, 'Save Freehand plugin settings');
  assert.deepEqual(confirms[0].message.split('\n').filter(Boolean), [
    'Save to your OMP user preferences for omp-freehand?',
    'Preset: Balanced → Inherit',
    DETAIL('preset','inherit'),
    'Telemetry: Manual → Inherit',
    DETAIL('telemetry','inherit'),
    'Pulse interval: 12 → 8',
    DETAIL('telemetryInterval',8),
    'Pulse interval = 8 is saved, but applies only when Telemetry is Auto, UI only, or Meter.',
    'Reloading replaces session-only Freehand changes; discovery changes require restart.'
  ]);
  assert.deepEqual(h.writes.map(({key,value}) => [key, value]), [['preset', 'inherit'], ['telemetry', 'inherit'], ['telemetryInterval', 8]]);
});

test('native settings form reports first writer failure without reload or success', async t => {
  const attempts = [];
  const h = await host(t, {ui:true, native:true, config:{preset:'inherit', telemetryInterval:8}, writeSetting:async (name,cwd,key,value) => {
    attempts.push({name,cwd,key,value});
    throw new Error('disk full');
  }});
  h.formQueue.push({data:{preset:'balanced', telemetryInterval:3}});
  h.confirmQueue.push(true);
  h.queue.push(options => options.find(option => option.startsWith('All settings')));
  const message = await h.run('settings advanced');
  assert.deepEqual(attempts, [{name:'omp-freehand', cwd:h.dir, key:'preset', value:'balanced'}]);
  assert.equal(h.writes.length, 0);
  assert.equal(h.settingsReads, 2);
  assert.equal(h.config.preset, 'inherit');
  assert.match(message, /could not save preset/i);
  assert.match(message, /disk full/);
  assert.doesNotMatch(message, /Saved preset/);
  assert.match(await h.run('status'), /prompt=normal/);
});

test('native settings form reports later writer failure, stops, and reloads saved keys', async t => {
  const attempts = [];
  const h = await host(t, {ui:true, native:true, config:{preset:'inherit', telemetry:'inherit', telemetryInterval:8}, writeSetting:async (name,cwd,key,value) => {
    attempts.push({name,cwd,key,value});
    if (key === 'telemetry') throw new Error('disk full');
    h.setConfig({...h.config, [key]:value});
  }});
  h.formQueue.push({data:{telemetryInterval:3, telemetry:'ui', preset:'balanced'}});
  h.confirmQueue.push(true);
  h.queue.push(options => options.find(option => option.startsWith('All settings')));
  const message = await h.run('settings advanced');
  assert.deepEqual(attempts.map(({key,value}) => [key, value]), [['preset', 'balanced'], ['telemetry', 'ui']]);
  assert.equal(h.settingsReads, 3);
  assert.equal(h.config.preset, 'balanced');
  assert.equal(h.config.telemetry, 'inherit');
  assert.equal(h.config.telemetryInterval, 8);
  assert.match(message, /^Saved preset = balanced\. Freehand could not save telemetry: (?:Error: )?disk full\. No remaining settings were attempted\./);
  assert.doesNotMatch(message, /Saved telemetry/);
  assert.doesNotMatch(message, /Saved telemetryInterval/);
  assert.match(await h.run('status'), /prompt=minimal/);
  assert.equal(j(await h.run('settings status')).settings.preferences.preset, 'balanced');
});

test('native settings form reports a project override after saving and reloading', async t => {
  const writes = [];
  const h = await host(t, {ui:true, native:true, config:{preset:'native'}, writeSetting:async (name,cwd,key,value) => {
    writes.push({name,cwd,key,value});
  }});
  h.formQueue.push({data:{preset:'balanced'}});
  h.confirmQueue.push(true);
  h.queue.push(options => options.find(option => option.startsWith('All settings')));
  const message = await h.run('settings advanced');
  assert.deepEqual(writes, [{name:'omp-freehand', cwd:h.dir, key:'preset', value:'balanced'}]);
  assert.equal(h.settingsReads, 3);
  assert.match(message, /Saved preset = balanced/);
  assert.match(message, /Effective preset is still native; check project overrides/);
  assert.match(await h.run('status'), /prompt=normal/);
});
test('freehand preset: exact-model binding gives shell-first file access; other models stay stock',async t=>{const h=await host(t,{native:true,config:{preset:'freehand'},saved:{...legacy,onlyModel:'test/model'}});assert.deepEqual(h.selection,['bash','task']);const prompt=await h.prep();assert(!prompt.systemPrompt.some(b=>/Freehand is optional/.test(b)));h.ctx.model={...model,id:'other'};assert.equal(await h.prep(),undefined);assert(h.selection.includes('read'));assert(!h.selection.includes('freehand_context'));});
test('transcript file: shorten and group omission are adopted, journaled and projected',async t=>{const h=await host(t,{native:true,config:{preset:'freehand'}});await h.prep();const status=JSON.parse(await h.run('transcript'));assert(status.path&&fs.existsSync(status.path));const doc=JSON.parse(fs.readFileSync(status.path,'utf8'));const a=doc.entries.find(e=>e.id==='a');a.text='summary of A';const cGroup=doc.entries.find(e=>e.id==='c').group;doc.entries=doc.entries.filter(e=>e.group!==cGroup);fs.writeFileSync(status.path,JSON.stringify(doc));await h.turn();const msgs=h.observe().messages;const ra=msgs.find(m=>m.toolCallId==='a');assert.match(ra.content[0].text,/summary of A/);assert(!msgs.some(m=>m.toolCallId==='c'));assert(!msgs.some(m=>m.role==='assistant'&&m.content.some(b=>b.type==='toolCall'&&b.id==='c')));assert(msgs.some(m=>m.toolCallId==='b'));const again=JSON.parse(fs.readFileSync(status.path,'utf8'));assert(!again.entries.some(e=>e.id==='c'));});
test('transcript file: invalid edit is rejected whole and reported by the meter',async t=>{const h=await host(t,{native:true,config:{preset:'freehand'}});await h.prep();const {path:p}=JSON.parse(await h.run('transcript'));const doc=JSON.parse(fs.readFileSync(p,'utf8'));doc.entries.find(e=>e.id==='a').id='fabricated';fs.writeFileSync(p,JSON.stringify(doc));const before=h.branch.length;h.events.turn_start({turnIndex:9},h.ctx);const r=await h.toolResult({toolName:'write'});assert.ok(r&&/^\[harness\] .*transcript edit rejected/.test(r.additionalContext));assert.equal(h.branch.length,before);await h.events.turn_end({turnIndex:9,message:{role:'assistant',usage:usage()},toolResults:[h.branch.find(e=>e.id==='r3').message]},h.ctx);assert.equal(h.branch.length,before);assert.equal(JSON.parse(fs.readFileSync(p,'utf8')).entries.find(e=>e.id==='fabricated'),undefined);});
test('meter: one neutral line per turn via tool_result additionalContext; cues off removes policy',async t=>{const h=await host(t,{native:true,config:{preset:'freehand-core',memoryMode:'native',telemetryInterval:3}});assert(h.selection.includes('freehand_context'));const p=await h.prep();assert(!p.systemPrompt.some(b=>/Freehand is optional/.test(b)));const end=i=>h.events.turn_end({turnIndex:i,message:{role:'assistant',content:[{type:'toolCall',id:'c'+i,name:'bash',arguments:{}}],usage:usage()},toolResults:[]},h.ctx);h.events.turn_start({turnIndex:1},h.ctx);const r1=await h.toolResult();const r2=await h.toolResult({toolName:'bash'});assert.ok(r1&&r1.additionalContext);assert.match(r1.additionalContext,/^\[harness\] turn 1 \| context /);assert.doesNotMatch(r1.additionalContext,/freehand_context|drop|shorten|no action/);assert.equal(r2.additionalContext,r1.additionalContext);await end(1);h.events.turn_start({turnIndex:2},h.ctx);assert.equal(await h.toolResult(),undefined);await end(2);h.events.turn_start({turnIndex:3},h.ctx);assert.equal(await h.toolResult(),undefined);await end(3);h.events.turn_start({turnIndex:4},h.ctx);const r4=await h.toolResult();assert.match(r4.additionalContext,/^\[harness\] turn 4 \| context /);});
test('meter: a final reply without tools delivers one meter at the next prompt',async t=>{
  const h=await host(t,{native:true,config:{preset:'freehand-core',memoryMode:'native',telemetryInterval:1}});
  const first=await h.prep(['base']);
  assert.equal(first.message,undefined);
  h.events.turn_start({turnIndex:0},h.ctx);
  await h.events.turn_end({turnIndex:0,message:{role:'assistant',content:[text('done')],usage:usage()},toolResults:[]},h.ctx);
  const next=await h.prep(['next']);
  assert.ok(next.message);
  assert.equal(next.message.customType,'freehand-meter');
  assert.equal(next.message.display,false);
  assert.match(next.message.content,/^\[harness\] turn 1 \| context /);
  const again=await h.prep(['next']);
  assert.equal(again.message,undefined);
});
test('meter: a tool turn that already carried the meter is not repeated',async t=>{
  const h=await host(t,{native:true,config:{preset:'freehand-core',memoryMode:'native',telemetryInterval:1}});
  await h.prep(['base']);
  h.events.turn_start({turnIndex:0},h.ctx);
  const r=await h.toolResult();
  assert.ok(r&&r.additionalContext.startsWith('[harness] '));
  await h.events.turn_end({turnIndex:0,message:{role:'assistant',content:[call('a','read')],usage:usage()},toolResults:[h.branch.find(e=>e.id==='r1').message]},h.ctx);
  const next=await h.prep(['next']);
  assert.equal(next.message,undefined);
});
test('meter: a prompt-delivered meter does not mask the next run first tool meter',async t=>{
  const h=await host(t,{native:true,config:{preset:'freehand-core',memoryMode:'native',telemetryInterval:1}});
  await h.prep(['base']);
  h.events.turn_start({turnIndex:0},h.ctx);
  await h.events.turn_end({turnIndex:0,message:{role:'assistant',content:[text('done')],usage:usage()},toolResults:[]},h.ctx);
  assert.ok((await h.prep(['next'])).message);
  const reads=h.ledgerReads;
  h.events.turn_start({turnIndex:0},h.ctx);
  const r=await h.toolResult();
  // Turns are cumulative across runs and 1-based, like FreeHand: this is the session's second turn.
  assert.ok(r&&r.additionalContext.startsWith('[harness] turn 2 | '),r?.additionalContext);
  assert.ok(h.ledgerReads>reads);
});
test('descriptive prompt accepts host Skill objects in ctx.skills and still strips the stock footer',async t=>{
  const adapter=()=>({
    async sync(_ctx,state){return {available:true,applied:state.promptTemplate?['systemPromptTemplates']:[],cleared:[]};},
    async clear(){return [];},
    async resolveTranscript(ctx){const file=path.join(ctx.cwd,'native-local','freehand-transcript.json');return {path:file,location:'native',address:'local://freehand-transcript.json',root:path.dirname(file)};},
  });
  const h=await host(t,{native:true,config:{preset:'freehand-core',memoryMode:'native'},nativeAdapter:adapter});
  h.ctx.skills=[{name:'alpha',description:'Alpha\nskill',filePath:'/s/alpha/SKILL.md',source:'user'}];
  // What OMP renders from the native template: the baked body, then the skills loop.
  const body=fs.readFileSync(path.join(h.dir,'native-local','freehand-system-prompt.md'),'utf8').split('{%')[0].trim();
  const footer='<critical>\n- Each response MUST advance the task; completion only stopping condition.\n</critical>';
  const out=(await h.prep([`${body}\n<skills>\n- alpha: Alpha skill\n</skills>`,`<project-context>\n<workstation>\n- OS: test\n</workstation>\n</project-context>\n\n${footer}`])).systemPrompt.join('\n');
  assert.doesNotMatch(out,/Each response MUST advance/);
  assert.match(out,/<workstation>/);
  assert.match(out,/alpha/);
});
test('descriptive template registers one exact pattern, follows model changes, and clears when descriptive ends',async t=>{
  const syncs=[];
  const adapter=()=>({
    async sync(_ctx,state){syncs.push(state);return {available:true,applied:state.promptTemplate?['systemPromptTemplates']:[],cleared:[]};},
    async clear(){return [];},
    async resolveTranscript(ctx){
      const file=path.join(ctx.cwd,'native-local','freehand-transcript.json');
      return {path:file,location:'native',address:'local://freehand-transcript.json',root:path.dirname(file)};
    },
  });
  const h=await host(t,{native:true,config:{preset:'freehand-core',memoryMode:'native'},nativeAdapter:adapter});
  assert.equal(syncs.at(-1).promptTemplate.pattern,'test/model');
  const file=path.join(h.dir,'native-local','freehand-system-prompt.md');
  assert.ok(fs.existsSync(file),'template written before the profile applies');
  const text=fs.readFileSync(file,'utf8');
  assert.match(text,/^You are a coding agent running in OMP\./);
  assert.match(text,/\{% for skill in skills %\}/);
  assert.match(await h.run('status'),/promptRouting=native template \(test\/model\)/);
  h.ctx.model={...model,id:'other'};
  await h.prep();
  assert.equal(syncs.at(-1).promptTemplate.pattern,'test/other');
  assert.match(await h.run('status'),/native template \(test\/other\)/);
  await h.run('prompt normal');
  assert.equal(syncs.at(-1).promptTemplate,null);
  assert.match(await h.run('status'),/per-turn replacement \(promptMode=normal\)/);
});

test('compaction freehand/last-resort map to session-only native overrides; native clears them',async t=>{const syncs=[];const adapter=()=>({async sync(_ctx,state){syncs.push(state);return {available:true,applied:[],cleared:[]};},async clear(){return [];},async resolveTranscript(){return {path:'unused',location:'temp',address:'unused',root:null};}});const h=await host(t,{native:true,config:{preset:'freehand'},nativeAdapter:adapter});const last=syncs.at(-1);assert.equal(last.compactionMode,'freehand');assert.equal(last.compactionReserve,95);assert.equal(last.reminders,'off');assert.equal(last.ttsr,'off');assert.equal(last.intentTracing,'off');assert.equal(last.bashOutput,'raw');assert.equal(last.autoPrune,'native');assert.equal(last.skillMode,'catalog');assert.equal(last.profile,'bash');assert.equal(h.events.session_before_compact,undefined);await h.run('compaction native');assert.equal(syncs.at(-1).compactionMode,'native');await h.run('compaction last-resort');assert.equal(syncs.at(-1).compactionMode,'last-resort');await h.run('compaction freehand');assert.equal(syncs.at(-1).compactionMode,'freehand');await h.run('compaction reserve 90');assert.equal(syncs.at(-1).compactionReserve,90);await h.events.session_shutdown({},h.ctx);});
test('session commands change every mode field and profile save model persists them',async t=>{const h=await host(t,{});for(const c of ['prompt descriptive','prompt context off','skills off','cues off','reminders off','ttsr off','intentTracing off','bashOutput raw','autoPrune off','meterStyle freehand','editTiming cache-aware','access both','transcript full','telemetry meter','compaction last-resort','compaction reserve 90'])await h.run(c);await h.run('profile save model');const saved=readProfile(h.profilePath);assert.equal(saved.onlyModel,'test/model');assert.equal(saved.promptMode,'descriptive');assert.equal(saved.promptProjectContext,false);assert.equal(saved.skillMode,'off');assert.equal(saved.cues,'off');assert.equal(saved.reminders,'off');assert.equal(saved.ttsr,'off');assert.equal(saved.intentTracing,'off');assert.equal(saved.bashOutput,'raw');assert.equal(saved.autoPrune,'off');assert.equal(saved.meterStyle,'freehand');assert.equal(saved.editTiming,'cache-aware');assert.equal(saved.contextAccess,'both');assert.equal(saved.transcriptScope,'full');assert.equal(saved.meter,true);assert.equal(saved.compactionMode,'last-resort');assert.equal(saved.compactionReserve,90);assert.match(await h.run('status'),/ttsr=off; tracing=off; bashOutput=raw; autoPrune=off; meterStyle=freehand; editTiming=cache-aware/);await h.run('access file');assert(!h.selection.includes('freehand_context'));await h.run('access tool');assert(h.selection.includes('freehand_context'));});

test('transcript location: a native adapter root is named as local:// and persists across shutdown',async t=>{
  const calls=[];
  const adapter=()=>({
    async sync(){return {available:true,applied:[],cleared:[]};},
    async clear(){calls.push('clear');return [];},
    async resolveTranscript(ctx){
      const file=path.join(ctx.cwd,'native-local','freehand-transcript.json');
      return {path:file,location:'native',address:'local://freehand-transcript.json',root:path.dirname(file)};
    },
  });
  const h=await host(t,{native:true,config:{preset:'freehand-core',memoryMode:'native'},nativeAdapter:adapter});
  const stock="You are omp's trusted coding assistant.\n\n\u2042 Runtime\nruntime\n\n\u2042 Tool Policy\npolicy";
  const prompt=await h.prep([stock]);
  const status=JSON.parse(await h.run('transcript'));
  assert.equal(status.location,'native');
  assert.equal(status.address,'local://freehand-transcript.json');
  assert.ok(fs.existsSync(status.path));
  assert(prompt.systemPrompt.some(block=>String(block).includes('local://freehand-transcript.json')));
  await h.events.session_shutdown({},h.ctx);
  assert.ok(fs.existsSync(status.path),'native transcript persists across shutdown');
  assert(calls.includes('clear'));
});

test('reminders command toggles a native todo.reminders override',async t=>{
  const syncs=[];
  const adapter=()=>({
    async sync(_ctx,state){syncs.push(state);return {available:true,applied:[],cleared:[]};},
    async clear(){return [];},
    async resolveTranscript(){return {path:'unused',location:'temp',address:'unused',root:null};},
  });
  const h=await host(t,{native:true,config:{preset:'balanced'},nativeAdapter:adapter});
  assert.equal(syncs.at(-1).reminders,'native');
  assert.match(await h.run('reminders off'),/disabled/);
  assert.equal(syncs.at(-1).reminders,'off');
  assert.match(await h.run('status'),/reminders=off/);
  assert.match(await h.run('reminders native'),/left on/);
  assert.equal(syncs.at(-1).reminders,'native');
});

test('transcript file: a rejection-like provider error reverts the adoption exactly',async t=>{
  const h=await host(t,{native:true,config:{preset:'freehand'}});
  await h.prep();
  const {path:p}=JSON.parse(await h.run('transcript'));
  const doc=JSON.parse(fs.readFileSync(p,'utf8'));
  const target=doc.entries.find(e=>e.id==='a');
  const original=target.text;
  target.text='summary of A';
  fs.writeFileSync(p,JSON.stringify(doc));
  await h.prep();
  assert.equal(transactionCommits(h).length,1,'adoption journaled');
  assert.match(JSON.parse(fs.readFileSync(p,'utf8')).entries.find(e=>e.id==='a').text,/summary of A/);
  await h.events.turn_end({turnIndex:10,message:{role:'assistant',stopReason:'error',errorMessage:'400 Bad Request: invalid request: messages with role tool must be followed by tool_calls',usage:usage()},toolResults:[]},h.ctx);
  const rollbacks=transactionRollbacks(h);
  assert.equal(rollbacks.length,1,'one exact inverse');
  assert.deepEqual(rollbacks[0].data.revert,[{entryType:BATCH_ENTRY,payload:{edits:[{id:'a',replacement:null}]}}]);
  assert.equal(JSON.parse(fs.readFileSync(p,'utf8')).entries.find(e=>e.id==='a').text,original,'file restored');
  h.events.turn_start({turnIndex:11},h.ctx);
  const meter=await h.toolResult({toolName:'write'});
  assert.match(meter.additionalContext,/transcript edit reverted: provider rejected the request \(HTTP 400\)/);
});

test('transcript file: unrelated provider failures never revert an adoption',async t=>{
  for(const errorMessage of ['429 Too Many Requests: rate limit exceeded','503 Service Unavailable','fetch failed: ECONNRESET','The operation was aborted']){
    const h=await host(t,{native:true,config:{preset:'freehand'}});
    await h.prep();
    const {path:p}=JSON.parse(await h.run('transcript'));
    const doc=JSON.parse(fs.readFileSync(p,'utf8'));
    doc.entries.find(e=>e.id==='a').text='summary of A';
    fs.writeFileSync(p,JSON.stringify(doc));
    await h.prep();
    const before=h.branch.length;
    await h.events.turn_end({turnIndex:10,message:{role:'assistant',stopReason:'error',errorMessage,usage:usage()},toolResults:[]},h.ctx);
    const undone=h.branch.slice(before).filter(e=>e.customType===BATCH_ENTRY&&e.data?.edits?.some(edit=>edit.replacement===null));
    assert.equal(undone.length,0,errorMessage);
    const after=JSON.parse(fs.readFileSync(p,'utf8')).entries;
    assert.match(after.find(e=>e.id==='a')?.text??`missing: ${after.map(e=>e.id).join(',')}`,/summary of A/,errorMessage);
    await h.events.session_shutdown({},h.ctx);
  }
});

test('transcript file: cache-aware timing defers a warm-cache break, leaves the file untouched, and applies after a model change',async t=>{
  const h=await host(t,{native:true,config:{preset:'freehand',editTiming:'cache-aware'}});
  for(let i=0;i<12;i++)h.branch.push({id:`big${i}`,type:'message',message:{role:'user',content:`big ${i} `+'z'.repeat(20000)}});
  await h.prep();
  const {path:p}=JSON.parse(await h.run('transcript'));
  const doc=JSON.parse(fs.readFileSync(p,'utf8'));
  doc.entries.find(e=>e.id==='a').text='summary of A';
  fs.writeFileSync(p,JSON.stringify(doc));
  const before=transactionCommits(h).length;
  await h.prep();
  assert.equal(transactionCommits(h).length,before,'warm cache defers');
  assert.match(JSON.parse(fs.readFileSync(p,'utf8')).entries.find(e=>e.id==='a').text,/summary of A/,'model content untouched');
  h.events.turn_start({turnIndex:5},h.ctx);
  const meter=await h.toolResult({toolName:'write'});
  assert.match(meter.additionalContext,/transcript edit deferred \(cache, ~\d+ calls to break even\)/);
  h.ctx.model={...model,id:'other'};
  await h.prep();
  assert.equal(transactionCommits(h).length,before+1,'cold cache applies');
  const applied=JSON.parse(fs.readFileSync(p,'utf8')).entries.find(e=>e.id==='a').text;
  assert.match(applied,/^\[FH a; recall\]\nsummary of A$/);
});

test('transcript file: cache-aware timing applies a warm-cache edit inside the last 8k tokens',async t=>{
  const h=await host(t,{native:true,config:{preset:'freehand',editTiming:'cache-aware'}});
  await h.prep();
  const {path:p}=JSON.parse(await h.run('transcript'));
  const doc=JSON.parse(fs.readFileSync(p,'utf8'));
  doc.entries.find(e=>e.id==='c').text='summary of C';
  fs.writeFileSync(p,JSON.stringify(doc));
  await h.prep();
  assert.equal(transactionCommits(h).length,1);
  assert.match(JSON.parse(fs.readFileSync(p,'utf8')).entries.find(e=>e.id==='c').text,/^\[FH c; recall\]\nsummary of C$/);
});

test('transcript file: immediate timing applies the same warm-cache edit',async t=>{
  const h=await host(t,{native:true,config:{preset:'freehand'}});
  for(let i=0;i<12;i++)h.branch.push({id:`big${i}`,type:'message',message:{role:'user',content:`big ${i} `+'z'.repeat(20000)}});
  await h.prep();
  const {path:p}=JSON.parse(await h.run('transcript'));
  const doc=JSON.parse(fs.readFileSync(p,'utf8'));
  doc.entries.find(e=>e.id==='a').text='summary of A';
  fs.writeFileSync(p,JSON.stringify(doc));
  await h.prep();
  assert.equal(transactionCommits(h).length,1);
  assert.match(JSON.parse(fs.readFileSync(p,'utf8')).entries.find(e=>e.id==='a').text,/^\[FH a; recall\]\nsummary of A$/);
});

// ---- Preset manager (Settings › Manage presets, /freehand presets)
const pickStart = prefix => options => options.find(option => option.startsWith(prefix));

test('preset manager rename retargets every rule that names the preset, in a valid order', async t => {
  const h = await host(t, {ui:true, native:true, config:{customPresets:'fh=freehand+compaction:native;x=freehand-core+memoryMode:native', agents:'main=fh,task', models:'*opus*=fh,*gpt*=x'}});
  h.queue.push(pickStart('fh · yours'), 'Rename', 'shell');
  h.confirmQueue.push(true);
  await h.run('presets');
  assert.deepEqual(h.writes.map(({key,value}) => [key, value]), [
    ['customPresets', 'fh=freehand+compaction:native;shell=freehand+compaction:native;x=freehand-core+memoryMode:native'],
    ['agents', 'main=shell,task'],
    ['models', '*opus*=shell,*gpt*=x'],
    ['customPresets', 'shell=freehand+compaction:native;x=freehand-core+memoryMode:native'],
  ]);
  for (let i = 1; i <= h.writes.length; i++) {
    const state = Object.fromEntries(h.writes.slice(0, i).map(({key,value}) => [key, value]));
    assert.equal(validateNativePreferences({customPresets:'fh=freehand+compaction:native;x=freehand-core+memoryMode:native', agents:'main=fh,task', models:'*opus*=fh,*gpt*=x', ...state}).ignored.length, 0, `step ${i} leaves valid settings`);
  }
});

test('preset manager refuses to delete a preset that rules still use, and deletes an unused one', async t => {
  const h = await host(t, {ui:true, native:true, config:{customPresets:'fh=freehand+compaction:native;spare=freehand-core+memoryMode:native', models:'*opus*=fh'}});
  h.queue.push(pickStart('fh · yours'), 'Delete');
  await h.run('presets');
  assert.equal(h.writes.length, 0);
  assert.ok(h.notifications.some(({x,type}) => type === 'warning' && /still used by Models rule \*opus\*=fh/.test(x)));
  h.queue.push(pickStart('spare · yours'), 'Delete');
  h.confirmQueue.push(true);
  await h.run('presets');
  assert.deepEqual(h.writes.map(({key,value}) => [key, value]), [['customPresets', 'fh=freehand+compaction:native']]);
});




test('the editor never offers toolProfile=off, but keeps an already saved off visible', async t => {
  const h = await host(t, {ui:true, native:true, config:{}});
  h.formQueue.push(() => undefined);
  h.queue.push(options => options.find(option => option.startsWith('Tools & prompt')));
  await h.run('settings advanced');
  assert.doesNotMatch(h.forms[0].html, /<option value="off"[^>]*>Off — Older saved value/);
  const saved = await host(t, {ui:true, native:true, config:{toolProfile:'off'}});
  saved.formQueue.push(() => undefined);
  saved.queue.push(options => options.find(option => option.startsWith('Tools & prompt')));
  await saved.run('settings advanced');
  assert.match(saved.forms[0].html, /<option value="off" selected>/);
});

test('edit timing also governs freehand_context edits: cache-aware holds a costly edit while the cache is warm', async t => {
  const dropped = out => (out?.messages ?? []).find(m => m.toolCallId === 'a')?.content?.[0]?.text?.startsWith('[FH a;');
  for (const timing of ['immediate', 'cache-aware']) {
    const h = await host(t, {native:true, config:{editTiming:timing}});
    h.branch.push(msg('u3', 'user', 'long follow-up ' + 'Z'.repeat(60000)));
    h.observe();
    await h.prep();
    const reply = await h.execute({action:'drop', ids:['a']});
    const out = await h.observe();
    if (timing === 'immediate') {
      assert.ok(dropped(out), 'immediate applies the drop at once');
      assert.doesNotMatch(reply, /cache-aware/);
    } else {
      assert.ok(!dropped(out), 'cache-aware holds the drop while the cache is warm and the edit would not pay off');
      assert.match(reply, /cache-aware/);
      h.ctx.model = {...h.ctx.model, id:'other-model'};
      assert.ok(dropped(await h.observe()), 'a cold cache (model switch) releases the held edit');
    }
  }
});


test('notes-backed OMP compaction keeps its baseline tools without affecting native delegation', async t => {
  let notes = true;
  const h = await host(t, {native:true, config:{preset:'freehand',compaction:'native'}, nativeAdapter:()=>({
    async ompFlag(){return notes;}, async sync(){return {available:true,applied:[],cleared:[]};}, async clear(){return [];},
    async resolveTranscript(ctx){return {path:path.join(ctx.cwd,'t.json'),location:'temp',address:'unused',root:null};},
  })});
  const needed=['context_notes','new_context','read','grep'];
  assert.deepEqual(h.selection, ['bash','read','grep','task','context_notes','new_context']);
  assert.ok(h.selection.includes('task'));
  assert.equal(j(await h.run('compaction')).nativeContext.configured,true);
  notes=false;
  await h.prep();
  assert.deepEqual(h.selection,['bash','task']);
  notes=true;
  await h.prep();
  assert.ok(needed.every(t=>h.selection.includes(t)));
  await h.run('tools custom bash');
  assert.deepEqual(h.selection,['bash'], 'an explicit custom tool list is not widened');
});

test('memory visibility round-trips without losing the baseline in native tool access', async t => {
  const h=await host(t,{native:true,config:{preset:'native', memoryMode:'lean'}});
  assert.ok(!h.selection.includes('recall'));
  await h.run('memory native');
  assert.ok(h.selection.includes('recall'));
  assert.ok(h.selection.includes('task'));
});

test('turning off cues does not turn off adaptive telemetry', async t => {
  const h = await host(t, {native:true, config:{telemetry:'adaptive',cues:'off',pressureThreshold:50}});
  h.branch.push({id:'r4',type:'message',message:result('huge','read','Z'.repeat(6000))});
  h.observe();
  h.ctx.getContextUsage = () => ({percent:80,tokens:8000,contextWindow:10000});
  const {additionalContext}=await h.events.tool_result({toolName:'read'}, h.ctx);
  assert.match(additionalContext,/^\[FH pulse\]/);
  assert.doesNotMatch(additionalContext,/Review:|Candidates:/);
});


test('the shell-first preset preserves host session tools without retaining Bash-replaceable file tools', async t => {
  const h=await host(t,{native:true,config:{preset:'freehand'},nativeTools:['bash','task','wait','yield','checkpoint','rewind','read','write','grep','edit']});
  assert.deepEqual(h.selection,['bash','task','wait','yield','checkpoint','rewind']);
  const status=j(await h.run('tools'));
  assert.deepEqual(status.ompSessionTools,{coordination:['task','wait','yield'],investigation:['checkpoint','rewind'],context:[]});
  const prompt=await h.prep();
  assert.match(prompt.systemPrompt.join('\n'),/coordination \(task, wait, yield\); investigation checkpoints \(checkpoint, rewind\)/);
  const noTask=await host(t,{native:true,config:{preset:'freehand'},nativeTools:['bash','wait','read','write']});
  assert.deepEqual(noTask.selection,['bash','wait']);
  assert.doesNotMatch((await noTask.prep()).systemPrompt.join('\n'),/coordination \(task|checkpoint, rewind/);
});

test('routing input keeps omitted text and clears only the rule explicitly set to none', async t => {
  const config={preset:'native',agents:'main=raw,task=guided',models:'*model*=worker',customPresets:'worker=guided'};
  const h=await host(t,{ui:true,native:true,config});
  h.queue.push(pickStart('Presets & routing'));
  h.formQueue.push({data:{agents:'',models:'none'}});
  h.confirmQueue.push(true);
  await h.run('settings advanced');
  assert.deepEqual(h.writes.map(({key,value})=>[key,value]),[['models','']]);
  assert.equal(h.config.agents,config.agents);
  assert.equal(h.config.customPresets,config.customPresets);
  const status=await h.run('status');
  assert.match(status,/preset=raw;/);
  assert.match(status,/presetSource=agent/);
});
test('settings RPC fallback exposes unified Presets, Models, and Roles routes', async t => {
  const h=await host(t,{ui:true,native:true,config:{preset:'native',customPresets:'spare=guided'},host:{routingInventory:async()=>({models:['test/model'],roles:['smol'],roleModels:{smol:'test/model'}})}});
  h.confirmQueue.push(true);
  h.queue.push('Presets — built-in and saved combinations',pickStart('spare · yours'),'Use for this session');
  await h.run('settings');
  assert(h.dialogs[0].options.includes('Presets — built-in and saved combinations'));
  const presetActions=h.dialogs.find(dialog=>dialog.title.startsWith('Freehand · Preset spare'));
  assert.deepEqual(presetActions.options,['Use for this session','Rename','Delete']);
  assert.equal(h.writes.length,0);
  assert.match(await h.run('status'),/preset=spare;/);
  h.queue.push('Targets — configure a Model or Role','Models — exact config for one model',options=>options.find(option=>option.startsWith('test/model')),undefined);
  await h.run('settings');
  const scopePicker=h.dialogs.find(dialog=>dialog.title==='Freehand · Configure');
  assert.deepEqual(scopePicker?.options,['Roles — config for a model role','Models — exact config for one model']);
  assert(h.dialogs.some(dialog=>dialog.options.includes('Models — exact config for one model')));
  const modelPicker=h.dialogs.find(dialog=>dialog.title==='Freehand · Select model');
  assert(modelPicker?.options.some(option=>option.startsWith('test/model')));
  h.queue.push('Targets — configure a Model or Role','Roles — config for a model role',options=>options.find(option=>option.startsWith('smol')),undefined);
  await h.run('settings');
  assert(h.dialogs.some(dialog=>dialog.options.includes('Roles — config for a model role')));
  const rolePicker=h.dialogs.find(dialog=>dialog.title==='Freehand · Select role');
  assert(rolePicker?.options.some(option=>option.startsWith('smol')));
});
test('preset rename rejects reserved, duplicate, and malformed names without saving', async t => {
  const h=await host(t,{ui:true,native:true,config:{preset:'native',customPresets:'fh=freehand;spare=guided'}});
  h.queue.push(pickStart('spare · yours'),'Rename','freehand','fh','Bad Name!');
  await h.run('presets');
  assert.equal(h.writes.length,0);
  const warnings=h.notifications.filter(({type})=>type==='warning').map(({x})=>x);
  assert.equal(warnings.length,3);
  assert.match(warnings[0],/built-in name/);
  assert.match(warnings[1],/already exists/);
  assert.match(warnings[2],/name/);
});
// ---- Native rows editor (ctx.ui.custom) driven like the TUI: factory(host, theme, keys, done).
const EDITOR_KEYS={tab:'\t',backtab:'\x1b[Z',down:'\x1b[B',enter:'\r',esc:'\x1b'};
function customEditor(){
  const editor={component:undefined,options:undefined};
  editor.ready=new Promise(resolve=>{editor.opened=resolve;});
  editor.custom=(factory,options)=>{
    editor.options=options;
    return new Promise(resolve=>{
      editor.component=factory({size:()=>({columns:100,rows:34}),requestRender:()=>{}},{fg:(_color,text)=>text,bold:text=>text},{},resolve);
      editor.opened(editor.component);
    });
  };
  editor.press=(...keys)=>{for(const key of keys)editor.component.handleInput(key);};
  editor.frame=()=>editor.component.render(100);
  return editor;
}
const editorOpened=(editor,run)=>Promise.race([editor.ready,run.then(()=>{throw new Error('the custom editor did not open');})]);
const definitionOf=text=>parseCustomPresets(`working=${text}`).get('working');
test('4-tab workspace loads a preset into Config, guards Esc, then saves only the selected model', async t => {
  const editor=customEditor();
  const targetConfigs=JSON.stringify({model:{'test/other':'balanced'},role:{}});
  const config={preset:'native',customPresets:'portable=guided+compaction:last-resort',targetConfigs};
  const h=await host(t,{ui:true,native:true,config,custom:editor.custom});
  const run=h.run('');
  await editorOpened(editor,run);
  assert.ok(editor.frame().some(line=>line.includes('[1 Targets]')));
  editor.press('m',EDITOR_KEYS.enter);
  assert.ok(editor.frame().some(line=>line.includes('Selected: Model test/model')));
  assert.ok(editor.frame().some(line=>line.includes('Active session:')));
  assert.ok(editor.frame().some(line=>line.includes('[2 Presets]')));
  editor.press('3');
  assert.ok(editor.frame().some(line=>line.includes('[3 Config]')));
  editor.press('2');
  assert.ok(editor.frame().some(line=>line.includes('[2 Presets]')));
  editor.press(EDITOR_KEYS.down,EDITOR_KEYS.enter);
  assert.ok(editor.frame().some(line=>line.includes('[3 Config]')));
  assert.ok(editor.frame().some(line=>line.includes('portable')));
  assert.ok(editor.frame().some(line=>line.includes('[3 Config]')));
  assert.ok(editor.frame().some(line=>line.includes('loaded portable')));
  editor.press(EDITOR_KEYS.esc);
  assert.ok(editor.frame().some(line=>line.includes('UNSAVED CHANGES')));
  editor.press(EDITOR_KEYS.esc);
  assert.ok(editor.frame().some(line=>line.includes('Based on guided')));
  editor.press('s');
  assert.ok(editor.frame().some(line=>line.includes('REVIEW')));
  editor.press(EDITOR_KEYS.enter);
  await run;
  assert.equal(h.writes.length,1);
  assert.equal(h.writes[0].key,'targetConfigs');
  const saved=JSON.parse(h.config.targetConfigs);
  assert.equal(saved.model['test/other'],'balanced');
  assert.deepEqual(definitionOf(saved.model['test/model']),{base:'guided',overrides:{compaction:'last-resort'}});
  assert.deepEqual(saved.role,{});
  assert.equal(h.config.customPresets,config.customPresets);
});

test('workspace C saves a preset snapshot without assigning the target', async t => {
  const editor=customEditor();
  const h=await host(t,{ui:true,native:true,config:{preset:'native',customPresets:'spare=guided'},custom:editor.custom});
  h.queue.push('portable-model');
  h.confirmQueue.push(true);
  const run=h.run('settings');
  await editorOpened(editor,run);
  editor.press('m',EDITOR_KEYS.enter,'3');
  assert.ok(editor.frame().some(line=>line.includes('Selected: Model test/model')));
  assert.ok(editor.frame().some(line=>line.includes('C Save as preset')));
  editor.press('c');
  await run;
  assert.deepEqual(h.writes.map(({key})=>key),['customPresets']);
  const library=parseCustomPresets(h.config.customPresets);
  assert.equal(library.get('portable-model').base,'native');
  assert.equal(library.get('spare').base,'guided');
  assert.equal(h.config.targetConfigs,undefined);
});

test('transcript editor appends one atomic transaction, settles on evidence, and meter details stays user-only', async t => {
  const h=await host(t,{ui:true,native:true,config:{preset:'freehand'}});
  await h.prep();
  const status=j(await h.run('transcript'));
  const legacyBefore=h.branch.filter(e=>e.customType===BATCH_ENTRY).length;
  let prefill='';
  h.ctx.ui.editor=async(_title,text)=>{prefill=text;const doc=j(text);doc.entries.find(e=>e.id==='a').text='editor summary';return JSON.stringify(doc,null,2);};
  h.confirmQueue.push(true);
  const applied=await h.run('transcript edit');
  assert.match(applied,/applied as one reversible transaction/);
  assert.equal(transactionCommits(h).length,1);
  assert.equal(h.branch.filter(e=>e.customType===BATCH_ENTRY).length,legacyBefore,'adoption is one transaction, not multi-entry');
  assert.match(prefill,/"id": "a"/);
  assert.match(readEdits(h.branch).get('a'),/^\[FH a; recall\]\neditor summary$/);
  assert.match(fs.readFileSync(status.path,'utf8'),/editor summary/);
  assert.equal(transactionEntries(h).some(e=>e.data?.kind==='settle'),false,'not settled before evidence');
  await h.toolResult({toolName:'write'});
  assert.equal(transactionEntries(h).some(e=>e.data?.kind==='settle'),true,'settled by a later tool result');
  const insp=await h.execute({action:'meter'});
  assert.doesNotMatch(insp,/childUsage|nativeLedger|overlay|latestRequest/,'model-facing meter has no details report');
  const prompt=await h.prep();
  assert(!prompt.systemPrompt.join('\n').includes('childUsage'),'prompt has no details report');
  const details=j(await h.run('meter details'));
  assert.equal(details.overlay.status,'measured');
  assert(details.overlay.projection.delta<0);
  assert.equal(details.overlay.afterRequestStatus,'pending');
  h.branch.push({id:'a3',type:'message',message:{role:'assistant',provider:'test',model:'model',stopReason:'stop',timestamp:2,content:[text('later')],usage:usage()}});
  const received=j(await h.run('meter details'));
  assert.equal(received.overlay.afterRequestStatus,'received');
  assert.equal(received.overlay.afterRequest.entryId,'a3');
  assert.equal(received.estimate.tokens,1234);
});

test('transcript editor cancel, missing UI and validation leave no transaction', async t => {
  const h=await host(t,{ui:true});
  await h.prep();
  h.ctx.ui.editor=async()=>undefined;
  assert.match(await h.run('transcript edit'),/cancelled/);
  assert.equal(transactionEntries(h).length,0);
  delete h.ctx.ui.editor;
  assert.match(await h.run('transcript edit'),/ctx\.ui\.editor/);
  assert.equal(transactionEntries(h).length,0);
  h.ctx.ui.editor=async(_title,text)=>text.replace('"id": "a"','"id": "forged"');
  assert.match(await h.run('transcript edit'),/rejected/);
  assert.equal(transactionEntries(h).length,0,'a stale or fabricated change is rejected whole');
  h.ctx.ui.editor=async(_title,text)=>{const doc=j(text);doc.entries.find(e=>e.id==='a').text='short';return JSON.stringify(doc,null,2);};
  const before=h.branch.length;
  assert.match(await h.run('transcript edit'),/cancelled/);
  assert.equal(h.branch.length,before,'declining the review writes nothing');
});

test('transcript range validates exact group ids and stages one transaction', async t => {
  const h=await host(t,{ui:true,native:true,config:{preset:'freehand'}});
  h.branch[1].message.content=h.branch[1].message.content.filter(block=>block.type!=='thinking');
  h.branch.push(msg('u3','user','later request'));
  await h.prep();
  h.observe();
  h.ctx.ui.editor=async()=> 'range summary';
  assert.match(await h.run('transcript range turn:missing g:u1'),/not an exact group ID/);
  assert.equal(transactionCommits(h).length,0);
  h.confirmQueue.push(true);
  assert.match(await h.run('transcript range g:u1 g:a1'),/applied as one reversible transaction/);
  assert.equal(transactionCommits(h).length,1);
  const projected=h.observe().messages;
  assert(!projected.some(message=>message.toolCallId==='a'),'the whole group is omitted');
  assert(projected.some(message=>message.role==='user'&&String(message.content).includes('range summary')),'the summary note is projected');
});

test('transcript range no-arg form lists groups, accepts exact ids and needs a summary', async t => {
  const h=await host(t,{ui:true,native:true,config:{preset:'freehand'}});
  h.branch[1].message.content=h.branch[1].message.content.filter(block=>block.type!=='thinking');
  h.branch.push(msg('u3','user','later request'));
  await h.prep();
  h.observe();
  h.ctx.ui.editor=async()=>undefined;
  h.queue.push(options=>options.find(option=>option.startsWith('g:u1 ')),options=>options.find(option=>option.startsWith('g:a1 ')));
  assert.match(await h.run('transcript range'),/no summary/);
  assert.equal(transactionCommits(h).length,0);
  h.ctx.ui.editor=async()=> 'interactive summary';
  h.queue.push(options=>options.find(option=>option.startsWith('g:u1 ')),options=>options.find(option=>option.startsWith('g:a1 ')));
  h.confirmQueue.push(true);
  assert.match(await h.run('transcript range'),/applied as one reversible transaction/);
  assert.equal(transactionCommits(h).length,1);
});

test('transcript rollback previews status and inverse and requires confirmation', async t => {
  const h=await host(t,{ui:true,native:true,config:{preset:'freehand'}});
  await h.prep();
  h.ctx.ui.editor=async(_title,text)=>{const doc=j(text);doc.entries.find(e=>e.id==='a').text='rollback me';return JSON.stringify(doc,null,2);};
  h.confirmQueue.push(true);
  await h.run('transcript edit');
  assert.equal(transactionCommits(h).length,1);
  h.confirmQueue.push(false);
  assert.match(await h.run('transcript rollback'),/cancelled/);
  assert.equal(transactionRollbacks(h).length,0);
  h.confirmQueue.push(true);
  assert.match(await h.run('transcript rollback'),/rolled back exactly/);
  assert.equal(transactionRollbacks(h).length,1);
  assert.equal(readEdits(h.branch).has('a'),false);
  const preview=h.dialogs.find(dialog=>dialog.title==='Roll back transcript transaction');
  assert.match(preview.message,/Status: pending/);
  assert.match(preview.message,/Recorded inverse:/);
  assert.match(preview.message,/"replacement": null/);
});

test('resume reports an unproven transaction for review and never rolls it back automatically', async t => {
  const h=await host(t,{defer:true,ui:true});
  const tx=stageTranscriptTransaction('root',{
    journal:[{entryType:BATCH_ENTRY,payload:{edits:[{id:'a',replacement:'short'}]}}],
    revert:[{entryType:BATCH_ENTRY,payload:{edits:[{id:'a',replacement:null}]}}],
  });
  h.branch.push({type:'custom',customType:tx.entry.entryType,data:tx.entry.payload});
  await h.events.session_start({},h.ctx);
  assert.equal(transactionRollbacks(h).length,0);
  assert(h.notifications.some(({x})=>/persisted but unproven/.test(x)),'the user is told to review');
  assert.equal(readEdits(h.branch).get('a'),'short','the unproven edit remains in place');
});

test('completion check is off by default, confirmed by exact argv, delegated on stop, and cleared', async t => {
  const h=await host(t,{ui:true,native:true,config:{preset:'balanced'}});
  assert.equal(j(await h.run('completion')).enabled,false);
  const calls=[];
  h.pi.exec=async(command,args,options)=>{calls.push({command,args,options});return {stdout:'ok',stderr:'',code:0,killed:false};};
  h.confirmQueue.push(true);
  assert.match(await h.run('completion set ["node","-v"]'),/enabled for this session only/);
  const dialog=h.dialogs.find(item=>item.title==='Enable completion check');
  assert.match(dialog.message,/"node","-v"/);
  const signal=new AbortController().signal;
  const last={role:'assistant',content:[text('done')],stopReason:'stop',timestamp:2};
  const stop={messages:[{role:'user',content:[text('go')],timestamp:1},last],last_assistant_message:last,signal};
  assert.equal(await h.events.session_stop(stop,h.ctx),undefined);
  assert.equal(calls.length,1);
  assert.equal(calls[0].command,'node');
  h.events.session_clear({},h.ctx);
  assert.equal(await h.events.session_stop(stop,h.ctx),undefined);
  assert.equal(calls.length,1,'session clear removes the check');
  h.confirmQueue.push(true);
  await h.run('completion set ["node","-v"]');
  await h.events.session_shutdown({},h.ctx);
  assert.equal(await h.events.session_stop(stop,h.ctx),undefined);
  assert.equal(calls.length,1,'session shutdown removes the check');
  await h.commands.freehand.handler('completion',{...h.ctx,agent:{kind:'sub'}});
  assert.match(h.notifications.at(-1).x,/main-session only/);
});

test('image attach uses the native composer paste without reading the file', async t => {
  const h=await host(t,{ui:true});
  const pasted=[];
  h.ctx.ui.supportsEditor=true;
  h.ctx.ui.pasteToEditor=async pathValue=>pasted.push(pathValue);
  h.confirmQueue.push(true);
  assert.match(await h.run('image attach ./missing image.png'),/pasted into the native OMP composer/);
  assert.deepEqual(pasted,['./missing image.png']);
  h.queue.push('./input.png');
  h.confirmQueue.push(true);
  await h.run('image attach');
  assert.equal(pasted.at(-1),'./input.png');
  h.ctx.ui.supportsEditor=false;
  h.confirmQueue.push(true);
  assert.match(await h.run('image attach ./other.png'),/native image paste|composer attachment/);
  assert.equal(pasted.length,2);
  h.ctx.ui.supportsEditor=true;
  h.confirmQueue.push(false);
  await h.run('image attach ./cancel.png');
  assert.equal(pasted.length,2,'a declined confirmation never reaches the composer');
  assert.equal(h.branch.length,sample().length,'no model message or branch change');
});

test('workspace freehand-command forwards to the user command handler', async t => {
  const h=await host(t,{ui:true,native:true,config:{preset:'native'}});
  h.ctx.ui.custom=async()=>({kind:'freehand-command',command:'meter details'});
  await h.run('settings');
  const details=j(h.notifications.at(-1).x);
  assert.equal(details.estimate.tokens,1234);
  assert.equal(details.latestRequest.status,'recorded');
});

const silentReply=(h,id,tools=1)=>{assert.equal(typeof h.events.assistant_message,'function','host observes finalized assistant replies');h.events.assistant_message({message:{id,role:'assistant',content:Array.from({length:tools},(_,i)=>call(`${id}-t${i}`,'read'))}},h.ctx);};
const visibleReply=(h,id)=>h.events.assistant_message({message:{id,role:'assistant',content:[text('visible progress update')]}},h.ctx);

test('reminders: progress delivered passively once per batch, visible text rearms',async t=>{
  const h=await host(t,{ui:true,native:true,config:{preset:'guided',telemetry:'manual',contextReminders:'off',progressSilentTurns:2,progressSilentSeconds:600}});
  await h.prep();
  h.events.turn_start({turnIndex:0},h.ctx);silentReply(h,'p1');
  assert.equal(await h.toolResult({toolName:'read'}),undefined,'one silent reply is below the threshold');
  h.events.turn_start({turnIndex:1},h.ctx);silentReply(h,'p2');
  const first=await h.toolResult({toolName:'read'});
  assert.match(first.additionalContext,/\[Freehand progress\] /);
  assert.match(first.additionalContext,/user's language/);
  assert.equal((await h.toolResult({toolName:'bash'})).additionalContext,first.additionalContext,'sibling repeats the identical batch string, one reminder per batch');
  h.events.turn_start({turnIndex:2},h.ctx);visibleReply(h,'v1');
  assert.equal(await h.toolResult({toolName:'read'}),undefined,'visible text reset the silent streak');
  h.events.turn_start({turnIndex:3},h.ctx);silentReply(h,'p3');
  assert.equal(await h.toolResult({toolName:'read'}),undefined,'one silent reply after the reset is below the threshold');
  h.events.turn_start({turnIndex:4},h.ctx);silentReply(h,'p4');
  assert.match((await h.toolResult({toolName:'read'})).additionalContext,/\[Freehand progress\] /,'re-armed in a later batch');
});

test('reminders: progress by silent seconds with a fake clock',async t=>{
  const h=await host(t,{ui:true,native:true,config:{preset:'guided',telemetry:'manual',contextReminders:'off',progressSilentTurns:99,progressSilentSeconds:60}});
  const realNow=Date.now;let now=1_000_000;Date.now=()=>now;
  try{
    await h.prep();
    h.events.turn_start({turnIndex:0},h.ctx);silentReply(h,'t1');
    assert.equal(await h.toolResult({toolName:'read'}),undefined,'one silent reply inside the window');
    now+=61_000;
    h.events.turn_start({turnIndex:1},h.ctx);silentReply(h,'t2');
    assert.match((await h.toolResult({toolName:'read'})).additionalContext,/\[Freehand progress\] /,'silence elapsed since the first silent reply');
  }finally{Date.now=realNow;}
});

test('reminders: progress cap holds until visible text',async t=>{
  const h=await host(t,{ui:true,native:true,config:{preset:'guided',telemetry:'manual',contextReminders:'off',progressSilentTurns:1,progressMaxReminders:1}});
  await h.prep();h.events.turn_start({turnIndex:0},h.ctx);
  silentReply(h,'c1');
  assert.match((await h.toolResult({toolName:'read'})).additionalContext,/\[Freehand progress\] /);
  h.events.turn_start({turnIndex:1},h.ctx);silentReply(h,'c2');
  assert.equal(await h.toolResult({toolName:'read'}),undefined,'cap of one consecutive reminder');
  visibleReply(h,'cv');silentReply(h,'c3');
  h.events.turn_start({turnIndex:2},h.ctx);
  assert.match((await h.toolResult({toolName:'read'})).additionalContext,/\[Freehand progress\] /,'visible text restored the cap');
});

test('reminders: periodic context counts rounds, nested and self results do not claim',async t=>{
  const h=await host(t,{native:true,config:{preset:'guided',telemetry:'manual',progressUpdates:'off',contextReminders:'periodic',contextReminderInterval:2}});
  await h.prep();h.events.turn_start({turnIndex:0},h.ctx);
  silentReply(h,'r1',3);
  assert.equal(await h.toolResult({toolName:'read'}),undefined,'three tools in one round are one round');
  h.events.turn_start({turnIndex:1},h.ctx);silentReply(h,'r2',1);
  assert.equal(await h.events.tool_result({toolName:'read',parentToolCallId:'parent'},h.ctx),undefined,'nested tool result carries nothing');
  assert.equal(await h.events.tool_result({toolName:'freehand_context'},h.ctx),undefined,'the context tool result itself carries nothing');
  assert.match((await h.toolResult({toolName:'read'})).additionalContext,/\[Freehand context\] /);
});

test('reminders: adaptive context dedups with the pulse in the same batch',async t=>{
  const h=await host(t,{native:true,config:{preset:'guided',progressUpdates:'off'}});
  h.branch.push({id:'r4',type:'message',message:result('big1','read','X'.repeat(5000))},{id:'r5',type:'message',message:result('big2','bash','Y'.repeat(4500))});
  h.observe();
  h.ctx.getContextUsage=()=>({tokens:6500,contextWindow:10000});
  const p1=await h.events.tool_result({toolName:'read'},h.ctx);
  const p2=await h.events.tool_result({toolName:'bash'},h.ctx);
  assert.match(p1.additionalContext,/\[FH pulse\]/);
  assert.doesNotMatch(p1.additionalContext,/\[Freehand context\]/,'no duplicate cleanup hint in the pulse batch');
  assert.equal(p2.additionalContext,p1.additionalContext);
});

test('reminders: paused edits suppress context reminders until resumed',async t=>{
  const h=await host(t,{native:true,config:{preset:'guided',telemetry:'manual',progressUpdates:'off',contextReminders:'periodic',contextReminderInterval:1}});
  await h.prep();h.events.turn_start({turnIndex:0},h.ctx);
  await h.run('edits pause');
  silentReply(h,'pp1');
  assert.equal(await h.toolResult({toolName:'read'}),undefined,'no context reminder while paused');
  await h.run('edits resume');
  h.events.turn_start({turnIndex:1},h.ctx);silentReply(h,'pp2');
  assert.match((await h.toolResult({toolName:'read'})).additionalContext,/\[Freehand context\] /);
});

test('reminders: progress needs the main interactive UI; subagents and stock get none',async t=>{
  const headless=await host(t,{native:true,config:{preset:'guided',telemetry:'manual',contextReminders:'off',progressSilentTurns:1}});
  await headless.prep();headless.events.turn_start({turnIndex:0},headless.ctx);
  silentReply(headless,'h1');
  assert.equal(await headless.toolResult({toolName:'read'}),undefined,'headless main receives no progress reminder');
  const subCtx={...headless.ctx,agent:{kind:'sub',name:'worker'}};
  headless.events.assistant_message({message:{id:'s1',role:'assistant',content:[call('s1-t','read')]}},subCtx);
  assert.equal(await headless.events.tool_result({toolName:'read'},subCtx),undefined,'subagent results carry no reminder');
  const stock=await host(t,{native:true,config:{preset:'stock',progressSilentTurns:1}});
  silentReply(stock,'k1');
  assert.equal(await stock.toolResult({toolName:'read'}),undefined,'stock sessions carry no reminder');
});

test('reminders: doctor exposes effective settings and native overrides win',async t=>{
  const guided=await host(t,{native:true,config:{preset:'guided'}});
  const d1=j(await guided.run('doctor'));
  assert.equal(d1.reminderSettings.progressUpdates,'on');
  assert.equal(d1.reminderSettings.contextReminders,'adaptive');
  const overridden=await host(t,{native:true,config:{preset:'guided',progressUpdates:'off',progressSilentTurns:7,progressSilentSeconds:90,progressMaxReminders:2,contextReminders:'periodic',contextReminderInterval:3}});
  const d2=j(await overridden.run('doctor'));
  assert.deepEqual(d2.reminderSettings,{progressUpdates:'off',progressSilentTurns:7,progressSilentSeconds:90,progressMaxReminders:2,contextReminders:'periodic',contextReminderInterval:3});
});
test('reminders: a stock session chosen by session override reports reminders forced off despite a saved preset',async t=>{
  const h=await host(t,{native:true,config:{preset:'balanced',progressUpdates:'on',contextReminders:'periodic'}});
  await h.run('preset stock');
  const d=j(await h.run('doctor'));
  assert.equal(d.preset,'stock');
  assert.equal(d.reminderSettings.progressUpdates,'off');
  assert.equal(d.reminderSettings.contextReminders,'off');
});

test('reminders: meter and progress combine into one identical string across concurrent results',async t=>{
  const h=await host(t,{ui:true,native:true,config:{preset:'freehand-core',memoryMode:'native',telemetryInterval:3,progressUpdates:'on',progressSilentTurns:1,contextReminders:'off'}});
  await h.prep();h.events.turn_start({turnIndex:0},h.ctx);
  silentReply(h,'m1');
  const [first,second,third]=await Promise.all([h.toolResult({toolName:'read'}),h.toolResult({toolName:'bash'}),h.toolResult({toolName:'grep'})]);
  assert.match(first.additionalContext,/\[harness\] turn 1 \| context /);
  assert.match(first.additionalContext,/\[Freehand progress\] /);
  assert.equal(second.additionalContext,first.additionalContext,'concurrent sibling never returns the meter alone');
  assert.equal(third.additionalContext,first.additionalContext);
  assert.equal(first.additionalContext.match(/\[harness\] turn 1/g).length,1,'meter line not duplicated');
});

test('reminders: auto pulse without candidates is not actionable and the periodic reminder rides with it',async t=>{
  const h=await host(t,{native:true,config:{preset:'balanced',progressUpdates:'off',contextReminders:'periodic',contextReminderInterval:1}});
  h.observe();await h.prep();h.events.turn_start({turnIndex:0},h.ctx);
  silentReply(h,'pa1');
  const r=await h.toolResult({toolName:'read'});
  assert.match(r.additionalContext,/\[FH pulse\][^]*Estimates\/partial ledger\./);
  assert.equal(r.additionalContext.match(/\[Freehand context\]/g).length,1,'periodic reminder present once');
});

test('reminders: stable adaptive pressure sends one reminder per alert and re-arms after it clears',async t=>{
  const h=await host(t,{native:true,config:{preset:'guided',cues:'off',progressUpdates:'off'}});
  // Two candidates of ~5000 tokens each, then a 10k-token tail that is not a candidate:
  // the cleanup pays under pressure but not at a 10-request horizon once pressure clears.
  h.branch.push({id:'r4',type:'message',message:result('big1','read','X'.repeat(20000))},{id:'r5',type:'message',message:result('big2','bash','Y'.repeat(20000))},msg('u9','user','T'.repeat(40000)));
  h.observe();await h.prep();
  h.ctx.getContextUsage=()=>({tokens:6500,contextWindow:10000});
  h.events.turn_start({turnIndex:0},h.ctx);
  const a=await h.toolResult({toolName:'read'});
  assert.equal(a.additionalContext.match(/\[Freehand context\]/g).length,1);
  h.events.turn_start({turnIndex:1},h.ctx);
  const b=await h.toolResult({toolName:'bash'});
  assert.doesNotMatch(b?.additionalContext??'',/\[Freehand context\]/,'unchanged alert does not repeat the reminder');
  h.ctx.getContextUsage=()=>({tokens:1500,contextWindow:10000});
  h.events.turn_start({turnIndex:2},h.ctx);
  assert.doesNotMatch((await h.toolResult({toolName:'read'}))?.additionalContext??'',/\[Freehand context\]/);
  h.ctx.getContextUsage=()=>({tokens:6500,contextWindow:10000});
  h.events.turn_start({turnIndex:3},h.ctx);
  assert.equal((await h.toolResult({toolName:'read'})).additionalContext.match(/\[Freehand context\]/g).length,1,'re-armed after the alert cleared');
});

test('reminders: paused edits keep progress counting while context stays silent',async t=>{
  const h=await host(t,{ui:true,native:true,config:{preset:'guided',telemetry:'manual',progressUpdates:'on',progressSilentTurns:2,contextReminders:'periodic',contextReminderInterval:1}});
  await h.prep();h.events.turn_start({turnIndex:0},h.ctx);
  await h.run('edits pause');
  silentReply(h,'pz1');silentReply(h,'pz2');
  const r=await h.toolResult({toolName:'read'});
  assert.match(r.additionalContext,/\[Freehand progress\] /);
  assert.doesNotMatch(r.additionalContext,/\[Freehand context\]/);
});
test('reminders: adaptive economics reminder waits for a cleanup that pays, then states the measured economics', async t => {
  const h = await host(t, {native:true, config:{preset:'guided', telemetry:'manual', progressUpdates:'off'}});
  // ~10k stale tokens, then a 60k-token tail that is not a candidate: at default prices the warm rebuild takes ~70 requests to repay.
  h.branch.push({id:'r4', type:'message', message:result('big1','read','X'.repeat(40_000))}, msg('u9','user','T'.repeat(240_000)));
  h.observe(); await h.prep();
  h.ctx.getContextUsage = () => ({tokens:100_000, contextWindow:200_000});
  assert.equal(await h.toolResult({toolName:'read'}), undefined, 'a ten-request horizon does not justify the rebuild');
  const economics = j(await h.execute({action:'inspect'})).reclaimable.economics;
  assert.ok(economics.removedTokens >= 8_000);
  assert.ok(economics.tailTokens >= 60_000 && economics.tailTokens < 60_100, 'the tail is every active message after the earliest candidate (here the sample result a), minus candidates');
  assert.equal(economics.priceSource, 'default');
  assert.equal(economics.pays, false);
  assert.equal(economics.reason, 'not-yet');
  for (let i = 0; i < 90; i++) h.branch.push({id:`a${i}`, type:'message', message:{role:'assistant', content:[text('ok')], usage:usage()}});
  h.observe();
  const out = await h.toolResult({toolName:'read'});
  assert.equal(out.additionalContext.match(/\[Freehand context\]/g).length, 1);
  assert.match(out.additionalContext, /^\[Freehand context\] ≈[\d.]+k tokens of stale output \(\d+% of context\) are re-read on every request at typical cache prices\. Cleanup costs a one-time cache rebuild and pays back after ≈\d+ requests; this session has made ≈90\. Review /);
  assert.match(out.additionalContext, /(freehand_context\(action="inspect"\)|prior results) and drop or shorten stale results in one batch; keep constraints and evidence\./);
});

test('reminders: a cold cache after a model switch says cleanup needs no rebuild', async t => {
  const h = await host(t, {native:true, config:{preset:'guided', telemetry:'manual', progressUpdates:'off'}});
  h.branch.push({id:'r4', type:'message', message:result('big1','read','X'.repeat(40_000))}, msg('u9','user','T'.repeat(240_000)));
  h.observe(); await h.prep();
  h.ctx.getContextUsage = () => ({tokens:20_000, contextWindow:200_000});
  assert.equal(await h.toolResult({toolName:'read'}), undefined, 'warm cache with a long tail stays quiet');
  h.ctx.model = {...model, id:'other-model'};
  await h.prep();
  const out = await h.toolResult({toolName:'read'});
  assert.match(out.additionalContext, /Cache is cold now: cleanup needs no rebuild\./);
  assert.equal(out.additionalContext.match(/\[Freehand context\]/g).length, 1);
});
