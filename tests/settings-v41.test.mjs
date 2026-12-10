import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {SETTINGS_SCHEMA,DEFAULT_UI,PRESETS,validateNativePreferences,effectiveUi,mergePreferences,resolveModeSettings} from '../src/settings.ts';
import {validateProfile,readProfile,saveProfile} from '../src/common.ts';
import {nativeSettingsForm,modelBindingSection,modelBindingSummary,applyModelBinding,editModelBinding} from '../src/ui.ts';
const legacy={version:1,profile:'context',memoryMode:'native',promptMode:'minimal',skillMode:'catalog',autoTelemetry:false,effortGrant:null};
const extended={...legacy,onlyModel:'test/model',promptMode:'descriptive',skillMode:'off',cues:'off',meter:true,meterStyle:'freehand',editTiming:'cache-aware',contextAccess:'file',transcriptScope:'safe',compactionMode:'freehand',compactionReserve:80,promptProjectContext:false,reminders:'off',ttsr:'off',intentTracing:'off',bashOutput:'raw',autoPrune:'off'};
const temp=t=>{const d=fs.mkdtempSync(path.join(os.tmpdir(),'fh41-test-'));t.after(()=>fs.rmSync(d,{recursive:true,force:true}));return d;};
const defaults=()=>Object.fromEntries(Object.entries(SETTINGS_SCHEMA).map(([key,field])=>[key,field.default]));
const selectValues=(html,name)=>{
  const block=String(html).match(new RegExp(`<select[^>]*name="${name}"[^>]*>[\\s\\S]*?</select>`,'i'));
  assert(block,`select ${name}`);
  return [...block[0].matchAll(/<option[^>]*value="([^"]*)"/gi)].map(match=>match[1]);
};
const numberInput=(html,name)=>{
  const tag=String(html).match(new RegExp(`<input[^>]*name="${name}"[^>]*>`,'i'));
  assert(tag,`number input ${name}`);
  return Object.fromEntries([...tag[0].matchAll(/\s([^\s=/>]+)(?:\s*=\s*"([^"]*)")?/g)].map(match=>[match[1],match[2]??'']));
};

test('schema accepts every new value and rejects malformed values',()=>{
  const valid={promptMode:'descriptive',promptProjectContext:false,skillMode:'off',cues:'off',telemetry:'meter',contextAccess:'both',transcriptScope:'full',compaction:'freehand',compactionReserve:99,reminders:'off',ttsr:'off',intentTracing:'off',bashOutput:'raw',autoPrune:'off',meterStyle:'freehand',editTiming:'cache-aware'};
  const accepted=validateNativePreferences(valid);
  assert.equal(accepted.status,'native');
  assert.deepEqual(accepted.preferences,valid);
  assert.deepEqual(accepted.ignored,[]);
  assert.equal(validateNativePreferences({compactionReserve:50}).preferences.compactionReserve,50);
  const rejected={promptMode:'descriptive-ish',promptProjectContext:'yes',skillMode:'some',cues:'maybe',telemetry:'metered',contextAccess:'all',transcriptScope:'unsafe',compaction:'early',compactionReserve:100,reminders:'maybe',ttsr:'auto',intentTracing:'sometimes',bashOutput:'minified',autoPrune:'always',meterStyle:'bars',editTiming:'later'};
  const result=validateNativePreferences(rejected);
  assert.equal(result.status,'native');
  assert.deepEqual(result.ignored.sort(),Object.keys(rejected).sort());
  assert.deepEqual(result.preferences,{});
  assert.deepEqual(validateNativePreferences({compactionReserve:49}).ignored,['compactionReserve']);
  assert.deepEqual(validateNativePreferences({compactionReserve:2.5}).ignored,['compactionReserve']);
  for(const value of ['inherit','on','off'])assert.deepEqual(validateNativePreferences({cues:value}).preferences,{cues:value});
});
test('presets freehand and hybrid map to the documented runtime shape',()=>{
  assert.equal(PRESETS.freehand.profile,'bash');
  assert.equal(PRESETS.freehand.promptMode,'descriptive');
  assert.equal(PRESETS.freehand.skillMode,'catalog');
  assert.equal(PRESETS.freehand.compactionMode,'freehand');
  assert.equal(PRESETS.freehand.ttsr,'off');
  assert.equal(PRESETS.freehand.intentTracing,'off');
  assert.equal(PRESETS.freehand.bashOutput,'raw');
  assert.equal(PRESETS.freehand.autoPrune,'native');
  assert.equal(PRESETS.freehand.meterStyle,'freehand');
  assert.equal(PRESETS.freehand.editTiming,'immediate');
  assert.equal(PRESETS.freehand.cues,'off');
  assert.equal(PRESETS.freehand.contextAccess,'file');
  assert.equal(PRESETS.freehand.transcriptScope,'safe');
  assert.equal(PRESETS.hybrid.profile,'hybrid');
  assert.equal(PRESETS.hybrid.contextAccess,'both');
  const freehand=mergePreferences(legacy,false,{preset:'freehand'});
  assert.equal(freehand.compactionMode,'freehand');
  assert.equal(freehand.ttsr,'off');
  assert.equal(freehand.intentTracing,'off');
  assert.equal(freehand.bashOutput,'raw');
  assert.equal(freehand.autoPrune,'native');
  assert.equal(freehand.meterStyle,'freehand');
  assert.equal(freehand.editTiming,'immediate');
  assert.equal(freehand.promptMode,'descriptive');
  assert.equal(freehand.meter,true);
  assert.equal(freehand.cues,'off');
  assert.equal(freehand.contextAccess,'file');
  assert.equal(freehand.transcriptScope,'safe');
  assert.equal(freehand.effortGrant,null);
  const hybrid=mergePreferences(legacy,false,{preset:'hybrid'});
  assert.equal(hybrid.profile,'hybrid');
  assert.equal(hybrid.contextAccess,'both');
  assert.equal(hybrid.compactionReserve,95);
  assert.deepEqual(mergePreferences(legacy,false,{}),legacy);
});

test('resolveModeSettings has documented defaults, explicit values and inherited base',()=>{
  assert.deepEqual(resolveModeSettings({}),{cues:'on',meter:false,meterStyle:'percent',editTiming:'immediate',contextAccess:'tool',transcriptScope:'safe',compactionMode:'native',compactionReserve:95,promptProjectContext:true,reminders:'native',ttsr:'native',intentTracing:'native',bashOutput:'native',autoPrune:'native'});
  assert.deepEqual(resolveModeSettings({cues:'off',telemetry:'meter',contextAccess:'file',transcriptScope:'full',compaction:'last-resort',compactionReserve:50,promptProjectContext:false}),{cues:'off',meter:true,meterStyle:'percent',editTiming:'immediate',contextAccess:'file',transcriptScope:'full',compactionMode:'last-resort',compactionReserve:50,promptProjectContext:false,reminders:'native',ttsr:'native',intentTracing:'native',bashOutput:'native',autoPrune:'native'});
  const base={cues:'off',meter:true,meterStyle:'percent',editTiming:'immediate',contextAccess:'both',transcriptScope:'full',compactionMode:'last-resort',compactionReserve:70,promptProjectContext:false,reminders:'off',ttsr:'native',intentTracing:'native',bashOutput:'native',autoPrune:'native'};
  assert.deepEqual(resolveModeSettings({cues:'inherit',telemetry:'inherit',contextAccess:'inherit',transcriptScope:'inherit',compaction:'inherit',promptProjectContext:undefined},base),base);
  assert.deepEqual(resolveModeSettings({contextAccess:'tool'},base).contextAccess,'tool');
  assert.equal(resolveModeSettings({},PRESETS.freehand).compactionMode,'freehand');
  assert.equal(resolveModeSettings({},PRESETS.freehand).meter,true);
  assert.equal(resolveModeSettings({},PRESETS.freehand).reminders,'off');
  assert.equal(resolveModeSettings({},PRESETS.freehand).cues,'off');
  assert.equal(resolveModeSettings({},PRESETS.freehand).compactionMode,'freehand');
  assert.equal(resolveModeSettings({preset:'freehand'}).cues,'off');
  assert.equal(resolveModeSettings({preset:'freehand'}).contextAccess,'file');
  assert.equal(resolveModeSettings({preset:'freehand'}).meter,true);
  assert.equal(resolveModeSettings({preset:'hybrid'}).contextAccess,'both');
  assert.equal(resolveModeSettings({preset:'freehand'},{contextAccess:'both'}).contextAccess,'file');
  assert.equal(resolveModeSettings({},PRESETS.hybrid).reminders,'off');
  assert.deepEqual(effectiveUi({}),DEFAULT_UI);
  assert.equal(effectiveUi({telemetry:'meter'}).meter,true);
  assert.equal(effectiveUi({telemetry:'ui'}).uiTelemetry,true);
});

test('old saved profiles still validate and new mode fields round-trip',t=>{
  assert.deepEqual(validateProfile(legacy),legacy);
  const d=temp(t),file=path.join(d,'profile.json');
  saveProfile(legacy,file);
  assert.deepEqual(readProfile(file),legacy);
  saveProfile(extended,file);
  assert.deepEqual(readProfile(file),extended);
  const withRows={...extended,modelProfiles:[{...legacy,onlyModel:'test/other',cues:'on',contextAccess:'both'}]};
  saveProfile(withRows,file);
  assert.deepEqual(readProfile(file),withRows);
  assert.throws(()=>validateProfile({...legacy,skillMode:'off',promptMode:'descriptive',compactionReserve:49}),/compaction reserve/);
  assert.throws(()=>validateProfile({...legacy,cues:'maybe'}),/cue mode/);
  assert.throws(()=>validateProfile({...legacy,contextAccess:'all'}),/context access/);
});

test('settings form renders every new field with clickable choices and exact bounds',()=>{
  const html=nativeSettingsForm(defaults(),null);
  assert.deepEqual(selectValues(html,'promptMode'),SETTINGS_SCHEMA.promptMode.values);
  assert.deepEqual(selectValues(html,'skillMode'),SETTINGS_SCHEMA.skillMode.values);
  assert.deepEqual(selectValues(html,'cues'),['inherit','on','off']);
  assert.deepEqual(selectValues(html,'contextAccess'),['inherit','tool','file','both']);
  assert.deepEqual(selectValues(html,'transcriptScope'),['inherit','safe','full']);
  assert.deepEqual(selectValues(html,'reminders'),['inherit','native','off']);
  assert.deepEqual(selectValues(html,'compaction'),['inherit','native','last-resort','freehand']);
  assert.deepEqual(selectValues(html,'ttsr'),['inherit','native','off']);
  assert.deepEqual(selectValues(html,'intentTracing'),['inherit','native','off']);
  assert.deepEqual(selectValues(html,'bashOutput'),['inherit','native','raw']);
  assert.deepEqual(selectValues(html,'autoPrune'),['inherit','native','off']);
  assert.deepEqual(selectValues(html,'meterStyle'),['inherit','freehand','percent']);
  assert.deepEqual(selectValues(html,'editTiming'),['inherit','immediate','cache-aware']);
  assert(selectValues(html,'telemetry').includes('meter'));
  const reserve=numberInput(html,'compactionReserve');
  assert.equal(reserve.type,'number');
  assert.equal(reserve.min,'50');
  assert.equal(reserve.max,'99');
  assert.equal(reserve.value,'95');
  assert.match(html,/name="promptProjectContext"/);
  assert.equal(SETTINGS_SCHEMA.agents.type,'string');
  assert.match(html,/<input type="text"[^>]*name="agents"[^>]*value="main"[^>]*>/);
});

test('settings form shows the current model and saved exact-model bindings',()=>{
  const saved={...legacy,onlyModel:'test/model',modelProfiles:[{...legacy,onlyModel:'test/other'}]};
  const section=modelBindingSection('test/model',saved);
  assert.match(section,/Current model:/);
  assert.match(section,/test\/model/);
  assert.match(section,/test\/other/);
  assert.match(section,/Remove binding for current model/);
  assert.match(modelBindingSection('test/third',saved),/Enable Freehand for current model/);
  const html=nativeSettingsForm(defaults(),{model:'test/model',saved});
  assert.match(html,/Current model/);
  assert.match(html,/Saved exact-model bindings/);
  assert.deepEqual(modelBindingSummary('test/model',saved),{current:'test/model',bindings:['test/model','test/other'],hasCurrent:true,global:false,count:2});
});

test('model binding reader/writer enables and removes exact-model profiles',async()=>{
  const writes=[];
  let store={...legacy,onlyModel:'keep/model'};
  const io={model:'test/model',snapshot:{...legacy,profile:'bash',promptMode:'descriptive',skillMode:'catalog'},read:()=>store,write:profile=>{writes.push(profile);store=profile;}};
  const enabled=await applyModelBinding('enable',io);
  assert.equal(enabled.changed,true);
  assert.equal(store.onlyModel,'test/model');
  assert.equal(store.profile,'bash');
  assert.deepEqual(store.modelProfiles.map(row=>row.onlyModel),['keep/model']);
  const removed=await applyModelBinding('remove',io);
  assert.equal(removed.changed,true);
  assert.equal(store.onlyModel,'keep/model');
  assert.equal(store.modelProfiles,undefined);
  const last=await applyModelBinding('remove',{...io,model:'keep/model'});
  assert.equal(store,null);
  assert.equal(writes.length,3);
  assert.deepEqual(await applyModelBinding('none',io),{changed:false,action:'none',model:'test/model',bindings:[]});
});

test('model binding menu uses injectable reader/writer and explicit confirmation',async()=>{
  let store={...legacy,onlyModel:'test/model'};
  const notifications=[],dialogs=[];
  const ctx={hasUI:true,model:{provider:'test',id:'model'},ui:{
    select:async(title,options)=>{dialogs.push({title,options});return 'Remove binding for current model';},
    confirm:async(title,message)=>{dialogs.push({title,message});return true;},
    notify:(message,level)=>notifications.push({message,level}),
  }};
  const result=await editModelBinding(ctx,{read:()=>store,write:profile=>{store=profile;}});
  assert.equal(result.changed,true);
  assert.equal(store,null);
  assert.match(notifications[0].message,/removed for test\/model/);
});
