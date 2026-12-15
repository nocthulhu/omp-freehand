import assert from "node:assert/strict";
import test from "node:test";
import { explainConfiguration } from "../src/guidance.ts";

const freehandBash = {
  profile: "bash",
  promptMode: "descriptive",
  contextAccess: "file",
  compactionMode: "freehand",
  telemetry: "meter",
  editTiming: "immediate",
  editsPaused: false,
  promptRouting: "native template (openai/gpt-x)",
};
const nativeContext = {
  profile: "context",
  promptMode: "normal",
  contextAccess: "tool",
  compactionMode: "native",
  telemetry: "manual",
  editTiming: "immediate",
  editsPaused: false,
  promptRouting: "per-turn replacement (promptMode=normal)",
};

test("stock by scope names the agents scope, leaves OMP alone, and points to the guide", () => {
  const text = explainConfiguration({ target: { preset: "stock", source: "scope" }, preferences: { agents: "main" } });
  assert.match(text, /Why \(scope\): this agent is not in the agents scope \(saved agents=main\)\./);
  assert.match(text, /Leaves OMP alone:/);
  assert.match(text, /\/freehand guide/);
  assert.doesNotMatch(text, /Active now/);
});

test("stock from a model rule names that rule as the reason", () => {
  const text = explainConfiguration({
    target: { preset: "stock", source: "model", rule: "*opus*" },
    preferences: { models: "*opus*=stock" },
  });
  assert.match(text, /Why \(rule\): model rule "\*opus\*=stock"/);
  assert.doesNotMatch(text, /Why \(scope\)/);
});

test("stock with nothing assigning it is reported as the default", () => {
  const text = explainConfiguration({
    target: { preset: "stock", source: "default" },
    preferences: {},
  });
  assert.match(text, /Why \(default\): nothing assigns a preset to this target/);
  assert.match(text, /Saved feature settings alone never activate Freehand\./);
  assert.doesNotMatch(text, /Why \(explicit\)|the saved global preset/);
});

test("a preset target with no active state is reported as inactive, without a stock reason", () => {
  const text = explainConfiguration({
    target: { preset: "freehand", source: "session" },
    preferences: {},
  });
  assert.match(text, /no active Freehand state in this session/);
  assert.match(text, /Target: Pure Freehand from this session's \/freehand preset\./);
  assert.doesNotMatch(text, /Why \(/);
});

test("saved values that match the active ones explain each difference from the preset", () => {
  const text = explainConfiguration({
    target: { preset: "freehand", source: "session" },
    preferences: { promptMode: "freehand", toolProfile: "hybrid" },
    active: {
      profile: "hybrid",
      promptMode: "freehand",
      contextAccess: "file",
      compactionMode: "freehand",
      telemetry: "meter",
      editTiming: "immediate",
      editsPaused: false,
      promptRouting: "per-turn replacement (promptMode=freehand)",
    },
  });
  assert.match(text, /^- Tool access: Hybrid instead of Bash\. Matches saved toolProfile=hybrid\.$/m);
  assert.match(text, /^- Prompt style: Freehand instead of Descriptive\. Matches saved promptMode=freehand\.$/m);
  assert.equal(text.match(/ instead of /g).length, 2);
  assert.doesNotMatch(text, /Not explained by saved settings/);
  assert.match(text, /freehand_context is not offered while Context access is Transcript file/);
});

test("differences no saved setting explains are not attributed to saved settings", () => {
  const text = explainConfiguration({
    target: { preset: "freehand", source: "session" },
    preferences: {},
    active: {
      profile: "bash",
      promptMode: "normal",
      contextAccess: "file",
      compactionMode: "freehand",
      telemetry: "manual",
      editTiming: "immediate",
      editsPaused: false,
      promptRouting: "per-turn replacement (promptMode=normal)",
    },
  });
  assert.match(text, /^- Prompt style: Normal instead of Descriptive\. Not explained by saved settings/m);
  assert.match(text, /^- Telemetry: Manual instead of Meter\. Not explained by saved settings/m);
  assert.doesNotMatch(text, /Saved (promptMode|telemetry)=/);
  assert.match(text, /Check for a session change or a prompt template/);
});

test("mixed global and rule: a rule preset overrides the saved fields it defines and reports them as not in effect", () => {
  const text = explainConfiguration({
    target: { preset: "freehand", source: "model", rule: "*opus*" },
    preferences: { promptMode: "freehand", toolProfile: "hybrid" },
    active: freehandBash,
  });
  assert.match(text, /^Preset: Pure Freehand, from model rule "\*opus\*=freehand"\.$/m);
  assert.match(text, /Compared with the Pure Freehand preset: no differences\./);
  assert.match(
    text,
    /Saved promptMode=freehand is overridden here by the Pure Freehand preset, which sets Prompt style to Descriptive\./,
  );
  assert.match(
    text,
    /Saved toolProfile=hybrid is overridden here by the Pure Freehand preset, which sets Tool access to Bash\./,
  );
});

test("mixed global and rule: saved fields a rule preset leaves unset still apply and are named as the cause", () => {
  const text = explainConfiguration({
    target: { preset: "native", source: "agent", rule: "task" },
    preferences: { contextAccess: "both" },
    active: {
      profile: "context",
      promptMode: "normal",
      contextAccess: "both",
      compactionMode: "native",
      telemetry: "manual",
      editTiming: "immediate",
      editsPaused: false,
      promptRouting: "per-turn replacement (promptMode=normal)",
    },
  });
  assert.match(text, /^Preset: Native, from agent rule "task=native"\.$/m);
  assert.match(
    text,
    /^- Context access: Tool \+ file instead of Tool\. Saved contextAccess=both fills a field the Native preset leaves unset\.$/m,
  );
});

test("a custom preset is compared against its base plus its own overrides", () => {
  const text = explainConfiguration({
    target: { preset: "lean", source: "model", rule: "*opus*" },
    preferences: { customPresets: "lean=freehand+compaction:native+editTiming:cache-aware" },
    active: {
      profile: "bash",
      promptMode: "descriptive",
      contextAccess: "file",
      compactionMode: "native",
      telemetry: "meter",
      editTiming: "cache-aware",
      editsPaused: false,
      promptRouting: "native template (openai/gpt-x)",
    },
  });
  assert.match(
    text,
    /Preset: lean \(custom, based on Pure Freehand: compaction=native, editTiming=cache-aware\), from model rule "\*opus\*=lean"\./,
  );
  assert.match(text, /Compared with the lean \(custom\) preset: no differences\./);
});

test("a saved telemetry value explains the manual telemetry difference from a session balanced preset", () => {
  const text = explainConfiguration({
    target: { preset: "balanced", source: "session" },
    preferences: { telemetry: "manual" },
    active: {
      profile: "context",
      promptMode: "minimal",
      contextAccess: "tool",
      compactionMode: "native",
      telemetry: "manual",
      editTiming: "cache-aware",
      editsPaused: false,
      promptRouting: "per-turn replacement (promptMode=minimal)",
    },
  });
  assert.match(text, /^- Telemetry: Manual instead of Auto\. Matches saved telemetry=manual\.$/m);
  assert.equal(text.match(/ instead of /g).length, 1);
});

test("paused edits are reported, get the pause check, and do not also get the cache-aware check", () => {
  const text = explainConfiguration({
    target: { preset: "native", source: "session" },
    preferences: { contextEditing: "paused", contextAccess: "both", editTiming: "cache-aware" },
    active: {
      profile: "context",
      promptMode: "normal",
      contextAccess: "both",
      compactionMode: "native",
      telemetry: "ui",
      editTiming: "cache-aware",
      editsPaused: true,
      promptRouting: "per-turn replacement (promptMode=normal)",
    },
  });
  assert.match(text, /^- Context edits: Paused\./m);
  assert.equal(text.split("\n").filter((line) => line.startsWith("- Check")).length, 1);
  assert.match(text, /^- Check that the pause is intended/m);
  assert.doesNotMatch(text, /held transcript edits/);
});

test("paused in this session while saved contextEditing is not paused says so", () => {
  const text = explainConfiguration({
    target: { preset: "native", source: "session" },
    preferences: {},
    active: { ...nativeContext, telemetry: "ui", editsPaused: true },
  });
  assert.match(text, /Paused in this session; saved contextEditing is not paused\./);
  assert.equal(text.split("\n").filter((line) => line.startsWith("- Check")).length, 1);
});

test("bash-only with transcript access and cache-aware timing gets both checks", () => {
  const text = explainConfiguration({
    target: { preset: "freehand", source: "session" },
    preferences: { editTiming: "cache-aware" },
    active: { ...freehandBash, editTiming: "cache-aware" },
  });
  assert.match(
    text,
    /^- Edit timing: Cache-aware instead of Immediate\. Saved editTiming=cache-aware fills a field the Pure Freehand preset leaves unset\./m,
  );
  assert.match(text, /^- Check that Bash covers file operations/m);
  assert.match(text, /check that bash alone can reach the transcript file/);
  assert.match(text, /^- Check for held transcript edits/m);
  assert.equal(text.split("\n").filter((line) => line.startsWith("- Check")).length, 2);
});

test("explaining a configuration does not change the saved preferences it reads", () => {
  const preferences = {
    promptMode: "freehand",
    toolProfile: "hybrid",
    customPresets: "lean=freehand+compaction:native",
  };
  const before = structuredClone(preferences);
  explainConfiguration({
    target: { preset: "freehand", source: "model", rule: "*opus*" },
    preferences,
    active: freehandBash,
  });
  assert.deepEqual(preferences, before);
});

test("an unassigned target with saved settings stays stock and leaves OMP untouched", () => {
  const text = explainConfiguration({
    target: { preset: "stock", source: "default" },
    preferences: { promptMode: "minimal" },
  });
  assert.match(text, /this session runs stock OMP/);
  assert.match(text, /Saved feature settings alone never activate Freehand\./);
  assert.doesNotMatch(text, /Active now:|Compared with/);
});

test("a role-config target explains its preset source and Full OMP choice", () => {
  const prefs = { targetConfigs: JSON.stringify({ model: {}, role: { smol: "guided" } }) };
  const text = explainConfiguration({
    target: { preset: "guided", source: "role-config", rule: "smol" },
    preferences: prefs,
    active: {
      profile: "context",
      promptMode: "normal",
      contextAccess: "tool",
      compactionMode: "native",
      telemetry: "adaptive",
      editTiming: "cache-aware",
      editsPaused: false,
      promptRouting: "per-turn replacement (promptMode=normal)",
    },
  });
  assert.match(text, /^Preset: Guided OMP, from role config \(smol\)\.$/m);
  assert.match(text, /Compared with the Guided OMP preset: no differences\./);
  const stock = explainConfiguration({
    target: { preset: "stock", source: "role-config", rule: "smol" },
    preferences: {},
  });
  assert.match(stock, /^Why \(config\): role config \(smol\) selects Full OMP\.$/m);
});

test("explain shows the progress cadence and adaptive context reminders for a freehand preset", () => {
  const text = explainConfiguration({
    target: { preset: "freehand", source: "session" },
    preferences: {},
    active: freehandBash,
  });
  assert.match(
    text,
    /^- Reminders \(progress\): Progress updates On\b.*\b5 silent responses\b.*\b60s\b.*\b3 reminders\b/m,
  );
  assert.match(text, /interactive only/);
  assert.match(text, /^- Reminders \(context\): Context reminders Adaptive\b/m);
});

test("explain shows adaptive context reminders for guided, balanced, freehand, freehand-omp and headless presets", () => {
  for (const preset of ["guided", "balanced", "freehand", "freehand-omp", "headless"]) {
    const base =
      preset === "guided"
        ? {
            profile: "context",
            promptMode: "normal",
            contextAccess: "tool",
            compactionMode: "native",
            telemetry: "manual",
            editTiming: "immediate",
            editsPaused: false,
            promptRouting: "per-turn replacement (promptMode=normal)",
          }
        : {
            profile: "context",
            promptMode: "minimal",
            contextAccess: "tool",
            compactionMode: "native",
            telemetry: "auto",
            editTiming: "cache-aware",
            editsPaused: false,
            promptRouting: "per-turn replacement (promptMode=minimal)",
          };
    const text = explainConfiguration({ target: { preset, source: "session" }, preferences: {}, active: base });
    assert.match(
      text,
      preset === "headless"
        ? /^- Reminders \(progress\): Progress updates Off\./m
        : /^- Reminders \(progress\): Progress updates On/m,
    );
    assert.match(text, /^- Reminders \(context\): Context reminders Adaptive\b/m);
  }
});

test("explain shows progress off and adaptive context reminders for native and raw presets", () => {
  for (const preset of ["native", "raw"]) {
    const text = explainConfiguration({
      target: { preset, source: "session" },
      preferences: {},
      active: nativeContext,
    });
    assert.match(text, /^- Reminders \(progress\): Progress updates Off\b/m);
    assert.match(text, /^- Reminders \(context\): Context reminders Adaptive\b/m);
  }
});

test("saved reminder fields fill the preset's unset reminder fields in explain, with their cadence", () => {
  const text = explainConfiguration({
    target: { preset: "autonomous", source: "session" },
    preferences: {
      progressUpdates: "on",
      progressSilentTurns: 7,
      contextReminders: "periodic",
      contextReminderInterval: 9,
    },
    active: {
      profile: "context",
      promptMode: "normal",
      contextAccess: "tool",
      compactionMode: "native",
      telemetry: "manual",
      editsPaused: false,
      editTiming: "immediate",
      promptRouting: "per-turn replacement (promptMode=normal)",
    },
  });
  assert.match(text, /^- Reminders \(progress\): Progress updates On: after 7 silent responses/m);
  assert.match(text, /^- Reminders \(context\): Context reminders Periodic: every 9 tool rounds\.$/m);
});

test("explicit cadence shows when saved progress updates are on under an off preset", () => {
  const text = explainConfiguration({
    target: { preset: "native", source: "session" },
    preferences: {
      progressUpdates: "on",
      progressSilentTurns: 7,
      progressSilentSeconds: 90,
      progressMaxReminders: 2,
    },
    active: nativeContext,
  });
  assert.match(text, /\b7 silent responses\b.*\b90s\b.*\b2 reminders\b/);
});

test("a rule preset reminder policy beats saved global fields it defines", () => {
  const text = explainConfiguration({
    target: { preset: "freehand", source: "model", rule: "*opus*" },
    preferences: { progressUpdates: "off", contextReminders: "periodic", contextReminderInterval: 9 },
    active: freehandBash,
  });
  assert.match(text, /^- Reminders \(progress\): Progress updates On\b.*\b5 silent responses\b/m);
  assert.match(text, /^- Reminders \(context\): Context reminders Adaptive\b/m);
});

test("paused edits suppress adaptive context reminders in explain", () => {
  const text = explainConfiguration({
    target: { preset: "guided", source: "session" },
    preferences: {},
    active: {
      profile: "context",
      promptMode: "normal",
      contextAccess: "tool",
      compactionMode: "native",
      telemetry: "manual",
      editTiming: "immediate",
      editsPaused: true,
      promptRouting: "per-turn replacement (promptMode=normal)",
    },
  });
  assert.match(text, /^- Reminders \(context\): Context reminders Adaptive\b.*paused/m);
});

test("a custom preset reminder override is shown in explain", () => {
  const text = explainConfiguration({
    target: { preset: "lean", source: "model", rule: "*opus*" },
    preferences: { customPresets: "lean=freehand+contextReminders:periodic+contextReminderInterval:3" },
    active: freehandBash,
  });
  assert.match(text, /^- Reminders \(context\): Context reminders Periodic\b.*\b3 tool rounds\b/m);
});

test("stock explain says Freehand reminders are off there and separate from OMP todo reminders", () => {
  const text = explainConfiguration({ target: { preset: "stock", source: "scope" }, preferences: { agents: "main" } });
  assert.match(text, /^Reminders: none\b.*\btodo reminders\b/m);
});

test("an inactive preset target explains its intended reminder policy without an active section", () => {
  const text = explainConfiguration({
    target: { preset: "balanced", source: "session" },
    preferences: {},
  });
  assert.match(text, /^Reminders: Progress updates On\b.*\b5 silent responses\b/m);
  assert.match(text, /Context reminders Adaptive:/);
  assert.match(text, /OMP todo reminders and policy cues/);
  assert.doesNotMatch(text, /Active now:/);
});

test("preset reminder fields win over saved ones; a saved cadence fills a field the preset leaves unset", () => {
  const active = {
    profile: "context",
    promptMode: "minimal",
    contextAccess: "tool",
    compactionMode: "native",
    telemetry: "auto",
    editTiming: "cache-aware",
    editsPaused: false,
    promptRouting: "per-turn replacement (promptMode=minimal)",
  };
  const overridden = explainConfiguration({
    target: { preset: "balanced", source: "session" },
    preferences: {
      progressUpdates: "off",
      progressSilentTurns: 7,
      contextReminders: "periodic",
      contextReminderInterval: 4,
    },
    active,
  });
  assert.doesNotMatch(overridden, /no differences/);
  assert.match(
    overridden,
    /^- Silent responses: 7 instead of 5\. Saved progressSilentTurns=7 fills a field the Balanced preset leaves unset\.$/m,
  );
  assert.doesNotMatch(overridden, /^- Progress updates:/m);
  assert.doesNotMatch(overridden, /^- Context reminders:/m);
  const contextOff = explainConfiguration({
    target: { preset: "balanced", source: "session" },
    preferences: { contextReminders: "off", contextReminderInterval: 4 },
    active,
  });
  assert.match(contextOff, /Compared with the Balanced preset: no differences\./);
  assert.doesNotMatch(contextOff, /^- Context reminder interval:/m);
});

test("adaptive context reminders show their repeat interval in the policy text", () => {
  const text = explainConfiguration({
    target: { preset: "worker", source: "session" },
    preferences: {},
    active: freehandBash,
  });
  assert.match(
    text,
    /^- Reminders \(context\): Context reminders Adaptive:.*\bRepeats every 16 tool rounds while cleanup is still available\./m,
  );
  const off = explainConfiguration({
    target: { preset: "unchained", source: "session" },
    preferences: { contextReminders: "off", contextReminderRepeat: 3 },
    active: freehandBash,
  });
  assert.doesNotMatch(off, /Repeats every/);
});

test("a saved adaptive repeat differs from the preset only while adaptive reminders are on", () => {
  const active = {
    profile: "context",
    promptMode: "minimal",
    contextAccess: "tool",
    compactionMode: "native",
    telemetry: "auto",
    editTiming: "cache-aware",
    editsPaused: false,
    promptRouting: "per-turn replacement (promptMode=minimal)",
  };
  const customPresets = "adaptive-reminders=autonomous+contextReminders:adaptive";
  const adaptive = explainConfiguration({
    target: { preset: "adaptive-reminders", source: "session" },
    preferences: { customPresets, contextReminders: "adaptive", contextReminderRepeat: 4 },
    active,
  });
  assert.match(
    adaptive,
    /^- Adaptive reminder repeat: 4 instead of 0\. Saved contextReminderRepeat=4 fills a field the adaptive-reminders \(custom\) preset leaves unset\.$/m,
  );
  const periodic = explainConfiguration({
    target: { preset: "autonomous", source: "session" },
    preferences: { contextReminders: "periodic", contextReminderRepeat: 4 },
    active,
  });
  assert.match(periodic, /^- Reminders \(context\): Context reminders Periodic: every 16 tool rounds\.$/m);
  assert.doesNotMatch(periodic, /^- Adaptive reminder repeat:/m);
});
