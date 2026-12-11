import assert from 'node:assert/strict';
import test from 'node:test';
import {explainConfiguration} from '../src/guidance.ts';

const freehandBash={profile:'bash',promptMode:'descriptive',contextAccess:'file',compactionMode:'freehand',telemetry:'meter',editTiming:'immediate',editsPaused:false,promptRouting:'native template (openai/gpt-x)'};
const nativeContext={profile:'context',promptMode:'normal',contextAccess:'tool',compactionMode:'native',telemetry:'manual',editTiming:'immediate',editsPaused:false,promptRouting:'per-turn replacement (promptMode=normal)'};

test('stock by scope names the agents scope, leaves OMP alone, and points to the guide', ()=>{
  const text=explainConfiguration({target:{preset:'stock',source:'scope'},preferences:{agents:'main'}});
  assert.match(text,/Why \(scope\): this agent is not in the agents scope \(saved agents=main\)\./);
  assert.match(text,/Leaves OMP alone:/);
  assert.match(text,/\/freehand guide/);
  assert.doesNotMatch(text,/Active now/);
});

test('stock from a model rule names that rule as the reason', ()=>{
  const text=explainConfiguration({target:{preset:'stock',source:'model',rule:'*opus*'},preferences:{models:'*opus*=stock'}});
  assert.match(text,/Why \(rule\): model rule "\*opus\*=stock"/);
  assert.doesNotMatch(text,/Why \(scope\)/);
});

test('stock chosen as the saved global preset is reported as explicit', ()=>{
  const text=explainConfiguration({target:{preset:'stock',source:'global'},preferences:{preset:'stock'}});
  assert.match(text,/Why \(explicit\): the saved global preset is stock\./);
});

test('a preset target with no active state is reported as inactive, without a stock reason', ()=>{
  const text=explainConfiguration({target:{preset:'freehand',source:'global'},preferences:{preset:'freehand'}});
  assert.match(text,/no active Freehand state in this session/);
  assert.match(text,/Target: Pure Freehand from the saved global preset\./);
  assert.doesNotMatch(text,/Why \(/);
});

test('global saved fields that beat the global preset are named as the cause of each difference', ()=>{
  const text=explainConfiguration({
    target:{preset:'freehand',source:'global'},
    preferences:{preset:'freehand',promptMode:'freehand',toolProfile:'hybrid'},
    active:{profile:'hybrid',promptMode:'freehand',contextAccess:'file',compactionMode:'freehand',telemetry:'meter',editTiming:'immediate',editsPaused:false,promptRouting:'per-turn replacement (promptMode=freehand)'},
  });
  assert.match(text,/^- Tool access: Hybrid instead of Bash\. Saved toolProfile=hybrid is a global setting/m);
  assert.match(text,/^- Prompt style: Freehand instead of Descriptive\. Saved promptMode=freehand is a global setting/m);
  assert.equal(text.match(/ instead of /g).length,2);
  assert.doesNotMatch(text,/Not explained by saved settings/);
  assert.match(text,/freehand_context is not offered while Context access is Transcript file/);
});

test('differences no saved setting explains are not attributed to saved settings', ()=>{
  const text=explainConfiguration({
    target:{preset:'freehand',source:'global'},
    preferences:{preset:'freehand'},
    active:{profile:'bash',promptMode:'normal',contextAccess:'file',compactionMode:'freehand',telemetry:'manual',editTiming:'immediate',editsPaused:false,promptRouting:'per-turn replacement (promptMode=normal)'},
  });
  assert.match(text,/^- Prompt style: Normal instead of Descriptive\. Not explained by saved settings/m);
  assert.match(text,/^- Telemetry: Manual instead of Meter\. Not explained by saved settings/m);
  assert.doesNotMatch(text,/Saved (promptMode|telemetry)=/);
  assert.match(text,/Check for a session change, a saved legacy profile, or a prompt template/);
});

test('mixed global and rule: a rule preset overrides the saved fields it defines and reports them as not in effect', ()=>{
  const text=explainConfiguration({
    target:{preset:'freehand',source:'model',rule:'*opus*'},
    preferences:{preset:'freehand',promptMode:'freehand',toolProfile:'hybrid'},
    active:freehandBash,
  });
  assert.match(text,/^Preset: Pure Freehand, from model rule "\*opus\*=freehand"\.$/m);
  assert.match(text,/Compared with the Pure Freehand preset: no differences\./);
  assert.match(text,/Saved promptMode=freehand is overridden here by the Pure Freehand preset, which sets Prompt style to Descriptive\./);
  assert.match(text,/Saved toolProfile=hybrid is overridden here by the Pure Freehand preset, which sets Tool access to Bash\./);
});

test('mixed global and rule: saved fields a rule preset leaves unset still apply and are named as the cause', ()=>{
  const text=explainConfiguration({
    target:{preset:'native',source:'agent',rule:'task'},
    preferences:{contextAccess:'both'},
    active:{profile:'context',promptMode:'normal',contextAccess:'both',compactionMode:'native',telemetry:'manual',editTiming:'immediate',editsPaused:false,promptRouting:'per-turn replacement (promptMode=normal)'},
  });
  assert.match(text,/^Preset: Native, from agent rule "task=native"\.$/m);
  assert.match(text,/^- Context access: Tool \+ file instead of Tool\. Saved contextAccess=both fills a field the Native preset leaves unset\.$/m);
});

test('a custom preset is compared against its base plus its own overrides', ()=>{
  const text=explainConfiguration({
    target:{preset:'lean',source:'model',rule:'*opus*'},
    preferences:{customPresets:'lean=freehand+compaction:native+editTiming:cache-aware'},
    active:{profile:'bash',promptMode:'descriptive',contextAccess:'file',compactionMode:'native',telemetry:'meter',editTiming:'cache-aware',editsPaused:false,promptRouting:'native template (openai/gpt-x)'},
  });
  assert.match(text,/Preset: lean \(custom, based on Pure Freehand: compaction=native, editTiming=cache-aware\), from model rule "\*opus\*=lean"\./);
  assert.match(text,/Compared with the lean \(custom\) preset: no differences\./);
});

test('a saved telemetry value beats a global balanced preset, which runs auto telemetry', ()=>{
  const text=explainConfiguration({
    target:{preset:'balanced',source:'global'},
    preferences:{preset:'balanced',telemetry:'manual'},
    active:{profile:'context',promptMode:'minimal',contextAccess:'tool',compactionMode:'native',telemetry:'manual',editTiming:'cache-aware',editsPaused:false,promptRouting:'per-turn replacement (promptMode=minimal)'},
  });
  assert.match(text,/^- Telemetry: Manual instead of Auto\. Saved telemetry=manual is a global setting and beats the Balanced preset\.$/m);
  assert.equal(text.match(/ instead of /g).length,1);
});

test('paused edits are reported, get the pause check, and do not also get the cache-aware check', ()=>{
  const text=explainConfiguration({
    target:{preset:'native',source:'global'},
    preferences:{preset:'native',contextEditing:'paused',contextAccess:'both',editTiming:'cache-aware'},
    active:{profile:'context',promptMode:'normal',contextAccess:'both',compactionMode:'native',telemetry:'manual',editTiming:'cache-aware',editsPaused:true,promptRouting:'per-turn replacement (promptMode=normal)'},
  });
  assert.match(text,/^- Context edits: Paused\./m);
  assert.equal(text.split('\n').filter(line=>line.startsWith('- Check')).length,1);
  assert.match(text,/^- Check that the pause is intended/m);
  assert.doesNotMatch(text,/held transcript edits/);
});

test('paused in this session while saved contextEditing is not paused says so', ()=>{
  const text=explainConfiguration({
    target:{preset:'native',source:'global'},
    preferences:{preset:'native'},
    active:{...nativeContext,editsPaused:true},
  });
  assert.match(text,/Paused in this session; saved contextEditing is not paused\./);
  assert.equal(text.split('\n').filter(line=>line.startsWith('- Check')).length,1);
});

test('bash-only with transcript access and cache-aware timing gets both checks', ()=>{
  const text=explainConfiguration({
    target:{preset:'freehand',source:'global'},
    preferences:{preset:'freehand',editTiming:'cache-aware'},
    active:{...freehandBash,editTiming:'cache-aware'},
  });
  assert.match(text,/^- Edit timing: Cache-aware instead of Immediate\. Saved editTiming=cache-aware is a global setting/m);
  assert.match(text,/^- Check that Bash covers file operations/m);
  assert.match(text,/check that bash alone can reach the transcript file/);
  assert.match(text,/^- Check for held transcript edits/m);
  assert.equal(text.split('\n').filter(line=>line.startsWith('- Check')).length,2);
});

test('an inherit preset reports saved settings and makes no preset comparison', ()=>{
  const text=explainConfiguration({
    target:{preset:'inherit',source:'global'},
    preferences:{promptMode:'minimal'},
    active:{...nativeContext,promptMode:'minimal',promptRouting:'per-turn replacement (promptMode=minimal)'},
  });
  assert.match(text,/^Preset: none \(preset=inherit\)\. Saved settings and OMP defaults apply\.$/m);
  assert.doesNotMatch(text,/Compared with/);
});

test('explaining a configuration does not change the saved preferences it reads', ()=>{
  const preferences={preset:'freehand',promptMode:'freehand',toolProfile:'hybrid',customPresets:'lean=freehand+compaction:native'};
  const before=structuredClone(preferences);
  explainConfiguration({target:{preset:'freehand',source:'model',rule:'*opus*'},preferences,active:freehandBash});
  assert.deepEqual(preferences,before);
});

test('Option A inherit leaves an unassigned target to OMP untouched', ()=>{
  const text=explainConfiguration({
    target:{preset:'inherit',source:'global'},
    preferences:{preset:'inherit',promptMode:'minimal'},
  });
  assert.match(text,/no active Freehand state in this session, so Freehand leaves OMP alone here/);
  assert.match(text,/Target: none \(preset=inherit\)\. An unassigned target inherits OMP's own rules untouched\./);
  assert.doesNotMatch(text,/Active now:|Compared with/);
});

test('a role-config target explains its preset source and Full OMP choice', ()=>{
  const prefs={targetConfigs:JSON.stringify({model:{},role:{smol:'guided'}})};
  const text=explainConfiguration({
    target:{preset:'guided',source:'role-config',rule:'smol'},
    preferences:prefs,
    active:{profile:'context',promptMode:'normal',contextAccess:'tool',compactionMode:'native',telemetry:'manual',editTiming:'immediate',editsPaused:false,promptRouting:'per-turn replacement (promptMode=normal)'},
  });
  assert.match(text,/^Preset: Guided OMP, from role config \(smol\)\.$/m);
  assert.match(text,/Compared with the Guided OMP preset: no differences\./);
  const stock=explainConfiguration({
    target:{preset:'stock',source:'role-config',rule:'smol'},
    preferences:{},
  });
  assert.match(stock,/^Why \(config\): role config \(smol\) selects Full OMP\.$/m);
});
