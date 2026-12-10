import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import freehand from '../src/core.ts';
import {createNativeAdapter} from '../src/native.ts';
import {parseAgentScope,agentInScope,validateNativePreferences,SETTINGS_SCHEMA} from '../src/settings.ts';
import {nativeSettingsForm,editNativeSettings} from '../src/ui.ts';

const zNode={optional(){return this;}};
const z=new Proxy({}, {get:()=>()=>zNode});
const model={provider:'test',id:'model',api:'anthropic-messages',thinking:{efforts:['minimal','low','medium','high']}};

function fakeAdapter(isolation={restored:[],promptAffected:false}){
  const calls={sync:[],clear:[],isolate:[]};
  return {
    calls,
    async sync(_ctx,state){calls.sync.push(state);return {available:true,applied:[],cleared:[]};},
    async clear(){calls.clear.push(true);return [];},
    async isolate(ctx){calls.isolate.push(ctx);return isolation;},
    async resolveTranscript(){return {path:'unused',location:'temp',address:'unused',root:null};},
  };
}

function makeHarness(t,{agent,sessionId='session-1',config={},adapter=fakeAdapter()}={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fh-scope-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const events={},tools={},commands={},notifications=[],status=[],widgets=[];
  const native=['bash','read','grep','task','wait','yield'];
  let selection=native.slice(),setCalls=0;
  const ctx={
    agent,cwd:dir,model:{...model},skills:[],hasUI:false,
    sessionManager:{getSessionId:()=>sessionId,getBranch:()=>[],getHeader:()=>({timestamp:Date.now()})},
    getContextUsage:()=>({tokens:100,contextWindow:1000}),
  };
  ctx.ui={notify:(message,level)=>notifications.push({message,level}),setStatus:(k,v)=>status.push({k,v}),setWidget:(k,v)=>widgets.push({k,v})};
  const pi={
    zod:z,
    on:(name,fn)=>events[name]=fn,
    registerTool:def=>tools[def.name]=def,
    registerCommand:(name,def)=>commands[name]=def,
    getActiveTools:()=>selection.slice(),
    getAllTools:()=>[...new Set([...native,...Object.keys(tools)])].map(name=>({name})),
    setActiveTools:async names=>{setCalls++;selection=names.slice();},
    getThinkingLevel:()=>'high',
    setThinkingLevel:()=>{},
    appendEntry:async()=>{},
  };
  freehand(pi,{
    nativeSettings:true,
    readSettings:async()=>({...config}),
    resolvePath:async()=>({path:path.join(dir,'freehand-profile.json'),source:'test'}),
    nativeAdapter:()=>adapter,
  });
  return {
    ctx,pi,events,tools,commands,notifications,status,widgets,adapter,dir,native,
    get selection(){return selection;},
    get setCalls(){return setCalls;},
    start:(target=ctx)=>events.session_start({},target),
    run:async(cmd,target=ctx)=>{await commands.freehand.handler(cmd,target);return notifications.at(-1)?.message??'';},
    execute:async(params,target=ctx)=>(await tools.freehand_context.execute('call',params,undefined,undefined,target)).content[0].text,
    before:(event,target=ctx)=>events.before_agent_start(event,target),
  };
}

test('parseAgentScope normalizes, dedupes, validates, and handles all/main',()=>{
  assert.deepEqual(parseAgentScope(' Main, TASK, task, scout '),{main:true,all:false,names:['task','scout']});
  assert.deepEqual(parseAgentScope('ALL'),{main:false,all:true,names:[]});
  assert.deepEqual(parseAgentScope('all,task'),{main:false,all:true,names:['task']});
  assert.ok(parseAgentScope('').error);
  assert.ok(parseAgentScope('task,foo bar').error);
  assert.ok(parseAgentScope(42).error);
  const all={main:false,all:true,names:[]};
  assert.equal(agentInScope(all,{kind:'sub',name:'task'}),true);
  assert.equal(agentInScope(all,{kind:'sub',name:'advisor'}),false);
  assert.equal(agentInScope({main:true,all:false,names:[]},{kind:'main'}),true);
  assert.equal(agentInScope({main:false,all:false,names:['scout']},{kind:'sub',name:'task'}),false);
});

test('agents setting validates, renders as text, and accepts form submissions',async()=>{
  const accepted=validateNativePreferences({agents:'main, task'});
  assert.deepEqual(accepted.preferences,{agents:'main, task'});
  assert.deepEqual(accepted.ignored,[]);
  assert.deepEqual(validateNativePreferences({agents:'task!'}).ignored,['agents']);
  const defaults=Object.fromEntries(Object.entries(SETTINGS_SCHEMA).map(([key,field])=>[key,field.default]));
  const html=nativeSettingsForm(defaults);
  assert.match(html,/<input type="text" name="agents" id="omp-freehand-agents" value="main"[^>]*>/);
  const notifications=[];
  const changes=await editNativeSettings({ui:{
    formDialog:async()=>({data:{agents:'task'}}),
    notify:(message,level)=>notifications.push({message,level}),
  }},{});
  assert.deepEqual(changes,[{key:'agents',value:'task'}]);
  const rejected=await editNativeSettings({ui:{
    formDialog:async()=>({data:{agents:'task!'}}),
    notify:(message,level)=>notifications.push({message,level}),
  }},{});
  assert.deepEqual(rejected,[]);
  assert.match(notifications.at(-1).message,/Invalid Freehand plugin settings submission/);
});

test('default scope leaves subagents stock, with isolation and no tool selection change',async t=>{
  const h=makeHarness(t,{agent:{kind:'sub',name:'task'},sessionId:'sub-default'});
  await h.start();
  assert.equal(h.tools.freehand_context,undefined);
  assert.equal(h.setCalls,0);
  assert.deepEqual(h.selection,h.native);
  assert.equal(h.adapter.calls.isolate.length,1);
  assert.deepEqual(h.adapter.calls.sync,[]);
});

test('agents main,task starts an in-scope subagent with the bash profile and yield retained',async t=>{
  const h=makeHarness(t,{agent:{kind:'sub',name:'task'},sessionId:'sub-task',config:{agents:'main,task',toolProfile:'bash'}});
  await h.start();
  assert.notDeepEqual(h.selection,h.native);
  assert(h.selection.includes('yield'));
  assert(h.selection.includes('freehand_context'));
  assert.equal(h.setCalls,1);
  assert.equal(h.adapter.calls.isolate.length,0);
  assert.equal(h.adapter.calls.sync.at(-1).profile,'bash');
  assert.match(await h.execute({action:'help'}),/freehand_context|actions|context/i);
});

test('agents task leaves main stock, does not register the tool, and reports the scope',async t=>{
  const h=makeHarness(t,{agent:{kind:'main'},sessionId:'main-out',config:{agents:'task'}});
  await h.start();
  assert.equal(h.tools.freehand_context,undefined);
  assert.equal(h.setCalls,0);
  assert.equal(h.adapter.calls.isolate.length,1);
  assert.match(await h.run('agents'),/Freehand agents: task/);
  assert.match(await h.run('status'),/not active/);
  assert.equal(await h.before({systemPrompt:['stock']}),undefined);
});

test('subagents sharing the parent local root get their own transcript and template files',async()=>{
  const {sessionFileName}=await import('../src/native.ts');
  const adapter=createNativeAdapter({loadHost:async()=>({findScopedSettings:()=>null})});
  const base={localProtocolOptions:{getArtifactsDir:()=>'/s/main',getSessionId:()=>'x'}};
  const main=await adapter.resolveTranscript({...base,agent:{kind:'main',id:'Main'}},'x');
  const sub=await adapter.resolveTranscript({...base,agent:{kind:'sub',id:'0-Task',name:'task'}},'y');
  assert.equal(main.address,'local://freehand-transcript.json');
  assert.equal(sub.address,'local://freehand-transcript.0-task.json');
  assert.notEqual(main.path,sub.path);
  assert.equal(sessionFileName({agent:{kind:'sub',id:'0-Task'}},'freehand-system-prompt.md'),'freehand-system-prompt.0-task.md');
});

test('adapter isolate restores ancestor baselines locally and clear removes them',async()=>{
  const values=new WeakMap();
  const local=settings=>{let map=values.get(settings);if(!map){map=new Map();values.set(settings,map);}return map;};
  // Mirrors OMP: overlay reads fall through to the parent and record values deep-merge across layers.
  const isRecord=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
  const effective=(settings,id)=>{const layers=[];let current=settings;while(current){const map=values.get(current);if(map?.has(id))layers.unshift(map.get(id));current=current.overlayParent?.();}if(!layers.length)return undefined;return layers.reduce((acc,v)=>isRecord(acc)&&isRecord(v)?{...acc,...v}:v);};
  const root={getProvenance:()=>undefined};
  const child={overlayParent:()=>root,getProvenance:()=>undefined};
  local(root).set('skillful',true);
  local(root).set('systemPromptTemplates',{'user/model':'C:/templates/user.md'});
  const handle=id=>({
    id,
    override(settings,value){
      const map=local(settings);
      if(value===undefined)map.delete(id); else map.set(id,value);
    },
    get(settings){return effective(settings,id);},
    provenance(settings){return effective(settings,id)===undefined?'global':'runtime';},
  });
  const handles={
    findScopedSettings:cwd=>cwd==='/parent'?root:cwd==='/child'?child:null,
    skillful:handle('skillful'),
    systemPromptTemplates:handle('systemPromptTemplates'),
  };
  const parent=createNativeAdapter({loadHost:async()=>handles});
  const parentCtx={cwd:'/parent',sessionManager:{getSessionId:()=>'parent-session'}};
  await parent.sync(parentCtx,{
    profile:'context',compactionMode:'native',compactionReserve:95,
    skillMode:'off',reminders:'native',
    promptTemplate:{pattern:'test/model',path:'C:/templates/freehand.md'},
  });
  assert.equal(effective(root,'skillful'),false);
  assert.deepEqual(effective(root,'systemPromptTemplates'),{
    'user/model':'C:/templates/user.md',
    'test/model':'C:/templates/freehand.md',
  });

  const isolated=createNativeAdapter({loadHost:async()=>handles});
  const childCtx={cwd:'/child',sessionManager:{getSessionId:()=>'child-session'}};
  const report=await isolated.isolate(childCtx);
  assert.deepEqual([...report.restored].sort(),['skillful','systemPromptTemplates']);
  assert.equal(report.promptAffected,true);
  assert.equal(effective(child,'skillful'),true);
  // The inherited pattern cannot be deleted from a merged record; it now points
  // at an empty template, so OMP renders its bundled prompt for this child.
  const shadowed=effective(child,'systemPromptTemplates');
  assert.equal(shadowed['user/model'],'C:/templates/user.md');
  assert.match(shadowed['test/model'],/omp-freehand[\\/]stock-system-prompt\.md$/);
  assert.equal(fs.readFileSync(shadowed['test/model'],'utf8').trim(),'');

  const cleared=await isolated.clear(childCtx);
  assert.deepEqual([...cleared].sort(),['skillful','systemPromptTemplates']);
  assert.equal(effective(child,'skillful'),false);
  assert.deepEqual(effective(child,'systemPromptTemplates'),{
    'user/model':'C:/templates/user.md',
    'test/model':'C:/templates/freehand.md',
  });
});

test('out-of-scope first prompt rebuilds and returns getSystemPrompt only when it differs',async t=>{
  const adapter=fakeAdapter({restored:['skillful'],promptAffected:true});
  const h=makeHarness(t,{agent:{kind:'sub',name:'task'},sessionId:'sub-prompt',adapter});
  await h.start();
  const hide=[],unhide=[];
  const promptCtx={
    ...h.ctx,
    hideSkill:async name=>hide.push(name),
    unhideSkill:async name=>unhide.push(name),
    getSystemPrompt:()=>['rebuilt prompt'],
  };
  const rebuilt=await h.before({systemPrompt:['stock prompt']},promptCtx);
  assert.deepEqual(rebuilt,{systemPrompt:['rebuilt prompt']});
  assert.deepEqual(hide,['__freehand_noop__']);
  assert.deepEqual(unhide,['__freehand_noop__']);
  assert.equal(await h.before({systemPrompt:['stock prompt']},promptCtx),undefined);

  const secondCtx={...promptCtx,sessionManager:{...h.ctx.sessionManager,getSessionId:()=>'sub-prompt-2'},getSystemPrompt:()=>['stock prompt']};
  await h.events.session_start({},secondCtx);
  assert.equal(await h.before({systemPrompt:['stock prompt']},secondCtx),undefined);
});

test('agents command overrides the process scope for later sessions',async t=>{
  const h=makeHarness(t,{agent:{kind:'main'},sessionId:'main-command',config:{agents:'task'}});
  await h.start();
  assert.equal(h.tools.freehand_context,undefined);
  assert.match(await h.run('agents'),/Freehand agents: task/);
  assert.match(await h.run('agents main,task'),/Applies to agent sessions started afterwards/);
  assert.match(await h.run('agents'),/Freehand agents: main,task \(session command override\)/);
  await h.events.session_start({},{
    ...h.ctx,
    sessionManager:{...h.ctx.sessionManager,getSessionId:()=>'main-next'},
  });
  assert.ok(h.tools.freehand_context);
});
