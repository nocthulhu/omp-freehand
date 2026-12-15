import { parseModelRules, matchModelRule, sessionPreset, formatAgentScope, withTargetConfig } from "../src/settings.ts";
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import freehand from "../src/core.ts";
import { createNativeAdapter } from "../src/native.ts";
import { parseAgentScope, agentInScope, validateNativePreferences, SETTINGS_SCHEMA } from "../src/settings.ts";
import { nativeSettingsForm, editNativeSettings } from "../src/ui.ts";

const zNode = {
  optional() {
    return this;
  },
};
const z = new Proxy({}, { get: () => () => zNode });
const model = {
  provider: "test",
  id: "model",
  api: "anthropic-messages",
  thinking: { efforts: ["minimal", "low", "medium", "high"] },
};

function fakeAdapter(isolation = { restored: [], promptAffected: false }) {
  const calls = { sync: [], clear: [], isolate: [] };
  return {
    calls,
    async sync(_ctx, state) {
      calls.sync.push(state);
      return { available: true, applied: [], cleared: [] };
    },
    async clear() {
      calls.clear.push(true);
      return [];
    },
    async isolate(ctx) {
      calls.isolate.push(ctx);
      return isolation;
    },
    async resolveTranscript(ctx) {
      const file = path.join(ctx.cwd, "freehand-transcript.json");
      return { path: file, location: "temp", address: file, root: null };
    },
  };
}

function makeHarness(
  t,
  { agent, sessionId = "session-1", config = {}, adapter = fakeAdapter(), host, nativeTools } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fh-scope-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const events = {},
    tools = {},
    commands = {},
    notifications = [],
    status = [],
    widgets = [];
  const native = nativeTools ?? ["bash", "read", "grep", "task", "wait", "yield"];
  let selection = native.slice(),
    setCalls = 0;
  const ctx = {
    agent,
    cwd: dir,
    model: { ...model },
    skills: [],
    hasUI: false,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => [],
      getHeader: () => ({ timestamp: Date.now() }),
    },
    getContextUsage: () => ({ tokens: 100, contextWindow: 1000 }),
  };
  ctx.ui = {
    notify: (message, level) => notifications.push({ message, level }),
    setStatus: (k, v) => status.push({ k, v }),
    setWidget: (k, v) => widgets.push({ k, v }),
  };
  const pi = {
    zod: z,
    on: (name, fn) => (events[name] = fn),
    registerTool: (def) => (tools[def.name] = def),
    registerCommand: (name, def) => (commands[name] = def),
    getActiveTools: () => selection.slice(),
    getAllTools: () => [...new Set([...native, ...Object.keys(tools)])].map((name) => ({ name })),
    setActiveTools: async (names) => {
      setCalls++;
      selection = names.slice();
    },
    getThinkingLevel: () => "high",
    setThinkingLevel: () => {},
    appendEntry: async () => {},
  };
  freehand(pi, {
    readSettings: async () => ({ ...config }),
    nativeAdapter: () => adapter,
    host,
    writeSetting: async (_name, _cwd, key, value) => {
      config[key] = value;
    },
  });
  t.after(async () => {
    for (const cmd of ["agents reset", "models reset"]) await commands.freehand?.handler(cmd, ctx).catch(() => {});
  });
  return {
    ctx,
    pi,
    events,
    tools,
    commands,
    notifications,
    status,
    widgets,
    adapter,
    dir,
    native,
    get selection() {
      return selection;
    },
    get setCalls() {
      return setCalls;
    },
    start: (target = ctx) => events.session_start({}, target),
    run: async (cmd, target = ctx) => {
      await commands.freehand.handler(cmd, target);
      return notifications.at(-1)?.message ?? "";
    },
    execute: async (params, target = ctx) =>
      (await tools.freehand_context.execute("call", params, undefined, undefined, target)).content[0].text,
    before: (event, target = ctx) => events.before_agent_start(event, target),
  };
}

test("parseAgentScope normalizes, dedupes, validates, and handles all/main", () => {
  assert.deepEqual(parseAgentScope(" Main, TASK, task, scout "), {
    main: true,
    all: false,
    names: ["task", "scout"],
    presets: {},
  });
  assert.deepEqual(parseAgentScope("ALL"), { main: false, all: true, names: [], presets: {} });
  assert.deepEqual(parseAgentScope("all,task"), { main: false, all: true, names: ["task"], presets: {} });
  assert.ok(parseAgentScope("").error);
  assert.ok(parseAgentScope("task,foo bar").error);
  assert.ok(parseAgentScope(42).error);
  const all = { main: false, all: true, names: [] };
  assert.equal(agentInScope(all, { kind: "sub", name: "task" }), true);
  assert.equal(agentInScope(all, { kind: "sub", name: "advisor" }), false);
  assert.equal(agentInScope(parseAgentScope("main,all,advisor=freehand-core"), { kind: "sub", name: "advisor" }), true);
  assert.equal(agentInScope({ main: true, all: false, names: [] }, { kind: "main" }), true);
  assert.equal(agentInScope({ main: false, all: false, names: ["scout"] }, { kind: "sub", name: "task" }), false);
});

test("agents setting validates, renders as text, and accepts form submissions", async () => {
  const accepted = validateNativePreferences({ agents: "main, task" });
  assert.deepEqual(accepted.preferences, { agents: "main, task" });
  assert.deepEqual(accepted.ignored, []);
  assert.deepEqual(validateNativePreferences({ agents: "task!" }).ignored, ["agents"]);
  const defaults = Object.fromEntries(Object.entries(SETTINGS_SCHEMA).map(([key, field]) => [key, field.default]));
  const html = nativeSettingsForm(defaults);
  assert.match(html, /<input type="text" name="agents" id="omp-freehand-agents" value="main"[^>]*>/);
  const notifications = [];
  const changes = await editNativeSettings(
    {
      ui: {
        formDialog: async () => ({ data: { agents: "task" } }),
        notify: (message, level) => notifications.push({ message, level }),
      },
    },
    {},
  );
  assert.deepEqual(changes, [{ key: "agents", value: "task" }]);
  const rejected = await editNativeSettings(
    {
      ui: {
        formDialog: async () => ({ data: { agents: "task!" } }),
        notify: (message, level) => notifications.push({ message, level }),
      },
    },
    {},
  );
  assert.deepEqual(rejected, []);
  assert.match(notifications.at(-1).message, /Invalid Freehand plugin settings submission/);
});

test("default scope leaves subagents stock, with isolation and no tool selection change", async (t) => {
  const h = makeHarness(t, { agent: { kind: "sub", name: "task" }, sessionId: "sub-default" });
  await h.start();
  assert.equal(h.tools.freehand_context, undefined);
  assert.equal(h.setCalls, 0);
  assert.deepEqual(h.selection, h.native);
  assert.equal(h.adapter.calls.isolate.length, 1);
  assert.deepEqual(h.adapter.calls.sync, []);
});

test("agents main,task starts an in-scope subagent with the bash profile and yield retained", async (t) => {
  const h = makeHarness(t, {
    agent: { kind: "sub", name: "task" },
    sessionId: "sub-task",
    config: { agents: "main,task=shell", customPresets: "shell=native+toolProfile:bash" },
  });
  await h.start();
  assert.notDeepEqual(h.selection, h.native);
  assert(h.selection.includes("yield"));
  assert(h.selection.includes("freehand_context"));
  assert.equal(h.setCalls, 1);
  assert.equal(h.adapter.calls.isolate.length, 0);
  assert.equal(h.adapter.calls.sync.at(-1).profile, "bash");
  assert.match(await h.execute({ action: "help" }), /freehand_context|actions|context/i);
});

test("agents task leaves main stock, does not register the tool, and reports the scope", async (t) => {
  const h = makeHarness(t, { agent: { kind: "main" }, sessionId: "main-out", config: { agents: "task" } });
  await h.start();
  assert.equal(h.tools.freehand_context, undefined);
  assert.equal(h.setCalls, 0);
  assert.equal(h.adapter.calls.isolate.length, 1);
  assert.match(await h.run("agents"), /Freehand agents: task/);
  assert.match(await h.run("status"), /stock OMP for this session \(model test\/model; agents=task; models=none\)/);
  assert.equal(await h.before({ systemPrompt: ["stock"] }), undefined);
});

test("subagents sharing the parent local root get their own transcript and template files", async () => {
  const { sessionFileName } = await import("../src/native.ts");
  const adapter = createNativeAdapter({ loadHost: async () => ({ findScopedSettings: () => null }) });
  const base = { localProtocolOptions: { getArtifactsDir: () => "/s/main", getSessionId: () => "x" } };
  const main = await adapter.resolveTranscript({ ...base, agent: { kind: "main", id: "Main" } }, "x");
  const sub = await adapter.resolveTranscript({ ...base, agent: { kind: "sub", id: "0-Task", name: "task" } }, "y");
  assert.equal(main.address, "local://freehand-transcript.json");
  assert.equal(sub.address, "local://freehand-transcript.0-task.json");
  assert.notEqual(main.path, sub.path);
  assert.equal(
    sessionFileName({ agent: { kind: "sub", id: "0-Task" } }, "freehand-system-prompt.md"),
    "freehand-system-prompt.0-task.md",
  );
});

test("adapter isolate restores ancestor baselines locally and clear removes them", async () => {
  const values = new WeakMap();
  const local = (settings) => {
    let map = values.get(settings);
    if (!map) {
      map = new Map();
      values.set(settings, map);
    }
    return map;
  };
  // Mirrors OMP: overlay reads fall through to the parent and record values deep-merge across layers.
  const isRecord = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  const effective = (settings, id) => {
    const layers = [];
    let current = settings;
    while (current) {
      const map = values.get(current);
      if (map?.has(id)) layers.unshift(map.get(id));
      current = current.overlayParent?.();
    }
    if (!layers.length) return undefined;
    return layers.reduce((acc, v) => (isRecord(acc) && isRecord(v) ? { ...acc, ...v } : v));
  };
  const root = { getProvenance: () => undefined };
  const child = { overlayParent: () => root, getProvenance: () => undefined };
  local(root).set("skillful", true);
  local(root).set("systemPromptTemplates", { "user/model": "C:/templates/user.md" });
  const handle = (id) => ({
    id,
    override(settings, value) {
      const map = local(settings);
      if (value === undefined) map.delete(id);
      else map.set(id, value);
    },
    get(settings) {
      return effective(settings, id);
    },
    provenance(settings) {
      return effective(settings, id) === undefined ? "global" : "runtime";
    },
  });
  const handles = {
    findScopedSettings: (cwd) => (cwd === "/parent" ? root : cwd === "/child" ? child : null),
    skillful: handle("skillful"),
    systemPromptTemplates: handle("systemPromptTemplates"),
  };
  const parent = createNativeAdapter({ loadHost: async () => handles });
  const parentCtx = { cwd: "/parent", sessionManager: { getSessionId: () => "parent-session" } };
  await parent.sync(parentCtx, {
    profile: "context",
    compactionMode: "native",
    compactionReserve: 95,
    skillMode: "off",
    reminders: "native",
    promptTemplate: { pattern: "test/model", path: "C:/templates/freehand.md" },
  });
  assert.equal(effective(root, "skillful"), false);
  assert.deepEqual(effective(root, "systemPromptTemplates"), {
    "user/model": "C:/templates/user.md",
    "test/model": "C:/templates/freehand.md",
  });

  const isolated = createNativeAdapter({ loadHost: async () => handles });
  const childCtx = { cwd: "/child", sessionManager: { getSessionId: () => "child-session" } };
  const report = await isolated.isolate(childCtx);
  assert.deepEqual([...report.restored].sort(), ["skillful", "systemPromptTemplates"]);
  assert.equal(report.promptAffected, true);
  assert.equal(effective(child, "skillful"), true);
  // The inherited pattern cannot be deleted from a merged record; it now points
  // at an empty template, so OMP renders its bundled prompt for this child.
  const shadowed = effective(child, "systemPromptTemplates");
  assert.equal(shadowed["user/model"], "C:/templates/user.md");
  assert.match(shadowed["test/model"], /omp-freehand[\\/]stock-system-prompt\.md$/);
  assert.equal(fs.readFileSync(shadowed["test/model"], "utf8").trim(), "");

  const cleared = await isolated.clear(childCtx);
  assert.deepEqual([...cleared].sort(), ["skillful", "systemPromptTemplates"]);
  assert.equal(effective(child, "skillful"), false);
  assert.deepEqual(effective(child, "systemPromptTemplates"), {
    "user/model": "C:/templates/user.md",
    "test/model": "C:/templates/freehand.md",
  });
});

test("out-of-scope first prompt rebuilds and returns getSystemPrompt only when it differs", async (t) => {
  const adapter = fakeAdapter({ restored: ["skillful"], promptAffected: true });
  const h = makeHarness(t, { agent: { kind: "sub", name: "task" }, sessionId: "sub-prompt", adapter });
  await h.start();
  const hide = [],
    unhide = [];
  const promptCtx = {
    ...h.ctx,
    hideSkill: async (name) => hide.push(name),
    unhideSkill: async (name) => unhide.push(name),
    getSystemPrompt: () => ["rebuilt prompt"],
  };
  const rebuilt = await h.before({ systemPrompt: ["stock prompt"] }, promptCtx);
  assert.deepEqual(rebuilt, { systemPrompt: ["rebuilt prompt"] });
  assert.deepEqual(hide, ["__freehand_noop__"]);
  assert.deepEqual(unhide, ["__freehand_noop__"]);
  assert.equal(await h.before({ systemPrompt: ["stock prompt"] }, promptCtx), undefined);

  const secondCtx = {
    ...promptCtx,
    sessionManager: { ...h.ctx.sessionManager, getSessionId: () => "sub-prompt-2" },
    getSystemPrompt: () => ["stock prompt"],
  };
  await h.events.session_start({}, secondCtx);
  assert.equal(await h.before({ systemPrompt: ["stock prompt"] }, secondCtx), undefined);
});

test("agents command overrides the process scope for later sessions", async (t) => {
  const h = makeHarness(t, {
    agent: { kind: "main" },
    sessionId: "main-command",
    config: { agents: "task" },
  });
  await h.start();
  assert.equal(h.tools.freehand_context, undefined);
  assert.match(await h.run("agents"), /Freehand agents: task/);
  assert.match(await h.run("agents main=native,task"), /Each session in this OMP process switches at its next prompt/);
  assert.match(await h.run("agents"), /Freehand agents: main=native,task \(session command override\)/);
  // The running main session leaves stock at its next prompt.
  await h.before({ systemPrompt: ["stock"] });
  assert.ok(h.tools.freehand_context);
  assert.match(await h.run("status"), /preset=native; agents=main=native,task/);
  assert.match(await h.run("agents reset"), /Freehand agents: task \(saved settings\)/);
});

test("agent presets and model rules parse, validate and resolve in precedence order", () => {
  const scope = parseAgentScope("Main=Freehand, task=freehand-core, all=stock, scout");
  assert.deepEqual(scope, {
    main: true,
    all: true,
    names: ["task", "scout"],
    presets: { main: "freehand", task: "freehand-core", all: "stock" },
  });
  assert.equal(formatAgentScope(scope), "main=freehand,all=stock,task=freehand-core,scout");
  assert.match(parseAgentScope("main=turbo").error, /Unknown preset "turbo"/);
  assert.match(parseAgentScope("main=raw,main=off").error, /two presets/);
  assert.ok(parseAgentScope("main=raw=off").error);
  const rules = parseModelRules("*DeepSeek-V4.1-Flash*=stock, anthropic/claude-opus-5.5=freehand, gpt-*=freehand-core");
  assert.deepEqual(
    rules.map((r) => r.pattern),
    ["*deepseek-v4.1-flash*", "anthropic/claude-opus-5.5", "gpt-*"],
  );
  assert.deepEqual(parseModelRules(""), []);
  assert.ok(parseModelRules("opus").error);
  assert.ok(parseModelRules("opus=fast").error);
  assert.ok(parseModelRules("a b=raw").error);
  // Whole provider/model key or the id alone; dots are literal.
  assert.equal(matchModelRule(rules, "commandcode/deepseek/deepseek-v4.1-flash")?.preset, "stock");
  assert.equal(matchModelRule(rules, "commandcode/deepseek/deepseek-v4x1-flash"), undefined);
  assert.equal(matchModelRule(rules, "Anthropic/Claude-Opus-5.5")?.preset, "freehand");
  assert.equal(matchModelRule(rules, "openai-codex/gpt-6.2-sol")?.preset, "freehand-core");
  assert.equal(matchModelRule(rules, null), undefined);
  const main = { kind: "main" },
    task = { kind: "sub", name: "task" },
    scout = { kind: "sub", name: "scout" },
    reviewer = { kind: "sub", name: "reviewer" };
  assert.deepEqual(sessionPreset(scope, [], main, "x/y"), { preset: "freehand", source: "agent", rule: "main" });
  assert.deepEqual(sessionPreset(scope, [], task, "x/y"), {
    preset: "freehand-core",
    source: "agent",
    rule: "task",
  });
  // A named subagent without its own preset falls back to all=.
  assert.deepEqual(sessionPreset(scope, [], scout, "x/y"), { preset: "stock", source: "agent", rule: "all" });
  // An in-scope agent nothing assigns runs stock: an entry without a preset implies none.
  assert.deepEqual(sessionPreset(parseAgentScope("main,scout"), [], scout, "x/y"), {
    preset: "stock",
    source: "default",
  });
  assert.deepEqual(sessionPreset(parseAgentScope("main"), [], reviewer, "x/y"), {
    preset: "stock",
    source: "scope",
  });
  assert.deepEqual(sessionPreset(parseAgentScope("main"), [], main, "x/y"), {
    preset: "stock",
    source: "default",
  });
  // A model rule beats the agent preset, but never widens the agent scope.
  assert.deepEqual(sessionPreset(scope, rules, main, "anthropic/claude-opus-5.5"), {
    preset: "freehand",
    source: "model",
    rule: "anthropic/claude-opus-5.5",
  });
  assert.deepEqual(sessionPreset(scope, rules, task, "deepseek/deepseek-v4.1-flash"), {
    preset: "stock",
    source: "model",
    rule: "*deepseek-v4.1-flash*",
  });
  assert.deepEqual(sessionPreset(parseAgentScope("main"), rules, reviewer, "anthropic/claude-opus-5.5"), {
    preset: "stock",
    source: "scope",
  });
});

test("models setting validates and renders as text", () => {
  const legacy = validateNativePreferences({ models: "*opus*=freehand", preset: "stock" });
  assert.deepEqual(legacy.preferences, { models: "*opus*=freehand" }, "a legacy saved preset is dropped silently");
  assert.deepEqual(legacy.ignored, []);
  assert.deepEqual(validateNativePreferences({ models: "*opus*=nope" }).ignored, ["models"]);
  assert.deepEqual(validateNativePreferences({ agents: "main=nope" }).ignored, ["agents"]);
  const defaults = Object.fromEntries(Object.entries(SETTINGS_SCHEMA).map(([key, field]) => [key, field.default]));
  assert.match(
    nativeSettingsForm(defaults),
    /<input type="text" name="models" id="omp-freehand-models" value=""[^>]*>/,
  );
  assert.doesNotMatch(nativeSettingsForm(defaults), /name="preset"/);
});

test("a model rule switches a running session between stock and Freehand at the next prompt", async (t) => {
  const h = makeHarness(t, {
    agent: { kind: "main" },
    sessionId: "model-rules",
    config: { agents: "main", models: "*deepseek-v4.1-flash*=stock,*opus-5.5*=freehand" },
  });
  h.ctx.model = { ...model, provider: "commandcode", id: "deepseek/deepseek-v4.1-flash" };
  await h.start();
  assert.equal(h.tools.freehand_context, undefined);
  assert.equal(h.adapter.calls.isolate.length, 1);
  assert.match(
    await h.run("status"),
    /stock OMP for this session \(model commandcode\/deepseek\/deepseek-v4.1-flash; agents=main; models=\*deepseek-v4.1-flash\*=stock,\*opus-5.5\*=freehand\)/,
  );
  // Same model: stays stock, no rebuild.
  assert.equal(await h.before({ systemPrompt: ["stock"] }), undefined);
  h.ctx.model = { ...model, provider: "anthropic", id: "claude-opus-5.5" };
  await h.before({ systemPrompt: ["stock"] });
  assert.ok(h.tools.freehand_context);
  assert.deepEqual(h.selection, ["bash", "task", "wait", "yield"]);
  assert.match(await h.run("status"), /^Freehand 1\.0\.5: bash; preset=freehand;/);
  assert.match(
    h.notifications.map((n) => n.message).join("\n"),
    /preset freehand \(model\) for anthropic\/claude-opus-5.5/,
  );
  const clears = h.adapter.calls.clear.length;
  h.ctx.model = { ...model, provider: "commandcode", id: "deepseek/deepseek-v4.1-flash" };
  await h.before({ systemPrompt: ["stock"] });
  // Back to stock: native selection and overrides restored, Freehand state gone.
  assert.deepEqual(h.selection, h.native);
  assert.ok(h.adapter.calls.clear.length > clears);
  assert.match(await h.run("status"), /stock OMP for this session/);
  assert.match(await h.execute({ action: "status" }).catch((e) => String(e)), /not active|unavailable|Freehand/i);
});

test("agent presets give main and a subagent different presets", async (t) => {
  const config = { agents: "main=freehand,task=freehand-core,scout=stock" };
  const main = makeHarness(t, { agent: { kind: "main" }, sessionId: "p-main", config });
  await main.start();
  assert.match(await main.run("status"), /^Freehand 1\.0\.5: bash; preset=freehand;/);
  const task = makeHarness(t, { agent: { kind: "sub", name: "task" }, sessionId: "p-task", config });
  await task.start();
  assert.match(await task.run("status"), /^Freehand 1\.0\.5: hybrid; preset=freehand-core;/);
  const scout = makeHarness(t, { agent: { kind: "sub", name: "scout" }, sessionId: "p-scout", config });
  await scout.start();
  assert.equal(scout.tools.freehand_context, undefined);
  assert.equal(scout.setCalls, 0);
  assert.match(await scout.run("status"), /stock OMP for this scout agent/);
});

test("a legacy saved preset is ignored: main stays stock; the session preset command switches and auto returns", async (t) => {
  const h = makeHarness(t, {
    agent: { kind: "main" },
    sessionId: "p-global",
    config: { agents: "main", preset: "stock" },
  });
  h.ctx.hasUI = true;
  await h.start();
  assert.equal(h.tools.freehand_context, undefined);
  assert.match(await h.run("preset raw"), /Preset raw applied for this session/);
  assert.ok(h.tools.freehand_context);
  assert.equal(h.status.at(-1)?.v, "FH: raw");
  await h.run("preset balanced");
  assert.equal(h.status.at(-1)?.v, "FH: balanced");
  await h.run("preset raw");
  assert.match(await h.run("status"), /preset=raw;.*prompt=raw/);
  // The rebuilt prompt is requested once at the next prompt.
  assert.match(await h.run("preset stock"), /now runs stock OMP/);
  assert.deepEqual(h.selection, h.native);
  assert.equal(h.status.at(-1)?.v, undefined);
  assert.equal(h.widgets.at(-1)?.v, undefined);
  assert.match(await h.run("preset auto"), /now runs stock OMP/);
  assert.match(await h.run("preset turbo"), /Presets: auto \| unchained \| freehand/);
});

test("models and agents commands override saved rules until reset", async (t) => {
  const h = makeHarness(t, {
    agent: { kind: "main" },
    sessionId: "p-cmd",
    config: { agents: "main=native" },
  });
  await h.start();
  assert.ok(h.tools.freehand_context);
  assert.match(await h.run("models *model*=stock"), /Freehand models: \*model\*=stock\. Each session/);
  await h.before({ systemPrompt: ["base"] });
  assert.match(await h.run("status"), /stock OMP for this session/);
  assert.match(await h.run("models bad"), /models unchanged/);
  assert.match(await h.run("models reset"), /Freehand models: none \(saved settings\)/);
  await h.before({ systemPrompt: ["base"] });
  assert.match(await h.run("status"), /^Freehand 1\.0\.5: context; preset=native;/);
  assert.match(await h.run("agents reset"), /Freehand agents: main=native \(saved settings\)/);
});

test("custom preset and assigned model role route using their own fields, and report the winning rule", async (t) => {
  const config = {
    promptMode: "raw",
    compaction: "last-resort",
    agents: "main=raw",
    customPresets: "quiet=freehand+compaction:native",
    models: "@smol=quiet",
  };
  let roles = ["smol"];
  const h = makeHarness(t, { agent: { kind: "main" }, config, host: { presetRoles: () => roles } });
  await h.start();
  const doctor = JSON.parse(await h.run("doctor"));
  assert.deepEqual(
    [doctor.version, doctor.preset, doctor.presetSource, doctor.presetRule],
    ["1.0.5", "quiet", "model", "@smol"],
  );
  assert.equal(doctor.freehandMode.compaction.mode, "native");
  assert.deepEqual(h.selection, ["bash", "task", "wait", "yield"]);
  assert.match(await h.run("status"), /presetSource=model \(@smol\); prompt=descriptive/);
  roles = []; // Changing an OMP role assignment can re-route even on the same model.
  await h.before({ systemPrompt: ["native"] });
  assert.match(await h.run("status"), /preset=raw;.*presetSource=agent \(main\); prompt=raw/);
  assert.match(await h.run("preset quiet"), /Preset quiet applied/);
  assert.match(await h.run("status"), /presetSource=session; prompt=descriptive/);
});

test("settings from stock save custom definitions and selectors together with advisory warnings", async (t) => {
  const config = { agents: "main=stock" };
  const h = makeHarness(t, {
    agent: { kind: "main" },
    config,
    host: { routingInventory: async () => ({ agents: ["task"], models: ["test/model"], roles: [] }) },
  });
  let review = "";
  h.ctx.hasUI = true;
  h.ctx.ui.formDialog = async () => ({
    data: {
      customPresets: "quiet=freehand+compaction:native",
      agents: "main=quiet,tsak",
      models: "unknown-model=stock",
    },
  });
  h.ctx.ui.confirm = async (_title, text) => {
    review = text;
    return true;
  };
  await h.start();
  await h.run("settings advanced");
  assert.match(review, /Check these rules before saving:/);
  assert.match(review, /tsak/);
  assert.match(review, /unknown-model/);
  assert.match(await h.run("status"), /preset=quiet;.*presetSource=agent \(main\)/);
  assert.equal(config.customPresets, "quiet=freehand+compaction:native");
});

test("specific preset leaves unrelated settings in force without overriding tool-off", async (t) => {
  const h = makeHarness(t, {
    agent: { kind: "main" },
    config: {
      preset: "raw",
      agents: "main=balanced",
      promptMode: "raw",
      editTiming: "cache-aware",
      toolProfile: "off",
    },
  });
  await h.start();
  assert.deepEqual(h.selection, h.native);
  const status = await h.run("status");
  assert.match(status, /^Freehand 1\.0\.5: off; preset=balanced;/);
  assert.match(status, /prompt=minimal/);
  assert.match(status, /editTiming=cache-aware/);
  const base = ["native prompt"];
  assert.equal(await h.before({ systemPrompt: base }), undefined);
});
test("Model > Role > Inherit: exact configs activate Freehand, then unmatched inherit returns to stock", async (t) => {
  const config = { preset: "inherit", agents: "main" };
  config.targetConfigs = withTargetConfig(
    config,
    { kind: "role", id: "smol" },
    { base: "freehand", overrides: { compaction: "native" } },
  );
  config.targetConfigs = withTargetConfig(
    config,
    { kind: "model", id: `${model.provider}/${model.id}` },
    { base: "guided", overrides: { compaction: "last-resort" } },
  );
  let roles = ["smol"];
  const h = makeHarness(t, {
    agent: { kind: "main" },
    sessionId: "precedence",
    config,
    host: { matchedRoles: () => roles },
  });
  await h.start();
  assert.match(
    await h.run("status"),
    /preset=guided;.*presetSource=model-config \(test\/model\);.*compaction=last-resort/,
  );
  h.ctx.model = { ...model, id: "other-model" };
  await h.before({ systemPrompt: ["base"] });
  assert.match(await h.run("status"), /preset=freehand;.*presetSource=role-config \(smol\);.*compaction=native/);
  roles = [];
  await h.before({ systemPrompt: ["base"] });
  assert.match(await h.run("status"), /stock OMP for this session/);
  assert.deepEqual(h.selection, h.native);
});

test("status follows exact role snapshots even when the base preset stays the same", async (t) => {
  const config = { agents: "main=native", customPresets: "focused=guided+compaction:last-resort" };
  config.targetConfigs = withTargetConfig(
    config,
    { kind: "role", id: "smol" },
    { base: "guided", overrides: { compaction: "last-resort" } },
  );
  config.targetConfigs = withTargetConfig(
    config,
    { kind: "role", id: "reviewer" },
    { base: "guided", overrides: { contextEditing: "paused" } },
  );
  let role = "smol";
  const h = makeHarness(t, {
    agent: { kind: "main" },
    sessionId: "role-status",
    config,
    host: { matchedRoles: () => [role] },
  });
  h.ctx.hasUI = true;
  await h.start();
  assert.equal(h.status.at(-1)?.v, "FH: focused");
  role = "reviewer";
  await h.before({ systemPrompt: ["base"] });
  assert.equal(h.status.at(-1)?.v, "FH: guided +1 · paused");
  await h.run("preset balanced");
  assert.match(h.status.at(-1)?.v, /^FH: balanced/);
  await h.run("preset auto");
  assert.equal(h.status.at(-1)?.v, "FH: guided +1 · paused");
});

test("Model > Role: the first matched role with a config wins, and roles never merge", async (t) => {
  const config = { preset: "native", agents: "main" };
  config.targetConfigs = withTargetConfig(config, { kind: "role", id: "reviewer" }, { base: "raw", overrides: {} });
  config.targetConfigs = withTargetConfig(config, { kind: "role", id: "smol" }, { base: "freehand", overrides: {} });
  const h = makeHarness(t, {
    agent: { kind: "main" },
    sessionId: "role-order",
    config,
    host: { matchedRoles: () => ["smol", "reviewer", "unconfigured"] },
  });
  h.ctx.model = { ...model, id: "other-model" };
  await h.start();
  assert.match(await h.run("status"), /preset=freehand;.*presetSource=role-config \(smol\)/);
});

test("a retry fallback re-resolves mid-run: the fallback model's own config outranks the session's role", async (t) => {
  const config = { agents: "main" };
  config.targetConfigs = withTargetConfig(config, { kind: "role", id: "smol" }, { base: "freehand", overrides: {} });
  config.targetConfigs = withTargetConfig(
    config,
    { kind: "model", id: "test/model-b" },
    { base: "guided", overrides: { compaction: "last-resort" } },
  );
  const h = makeHarness(t, {
    agent: { kind: "sub", name: "scout" },
    sessionId: "fallback-mid-run",
    config,
    host: { matchedRoles: () => ["smol"] },
  });
  h.ctx.model = { ...model, id: "model-a" };
  await h.start();
  assert.match(await h.run("status"), /preset=freehand;.*presetSource=role-config \(smol\)/);
  // OMP swaps the model, then emits retry_fallback_applied; no before_agent_start follows.
  h.ctx.model = { ...model, id: "model-b" };
  await h.events.retry_fallback_applied(
    { type: "retry_fallback_applied", from: "test/model-a", to: "test/model-b", role: "smol" },
    h.ctx,
  );
  assert.match(
    await h.run("status"),
    /preset=guided;.*presetSource=model-config \(test\/model-b\);.*compaction=last-resort/,
  );
  // A fallback model without its own config keeps the session's role config.
  h.ctx.model = { ...model, id: "model-c" };
  await h.events.retry_fallback_applied(
    { type: "retry_fallback_applied", from: "test/model-b", to: "test/model-c", role: "smol" },
    h.ctx,
  );
  assert.match(await h.run("status"), /preset=freehand;.*presetSource=role-config \(smol\)/);
});

test("unassigned preset inherit runs stock OMP until a session preset override is applied", async (t) => {
  const h = makeHarness(t, { agent: { kind: "main" }, sessionId: "inherit-stock", config: {} });
  h.ctx.hasUI = true;
  await h.start();
  assert.equal(h.tools.freehand_context, undefined);
  assert.equal(h.setCalls, 0);
  assert.equal(await h.before({ systemPrompt: ["base"] }), undefined);
  assert.match(await h.run("status"), /stock OMP for this session/);
  assert.match(await h.run("preset raw"), /Preset raw applied for this session/);
  assert.ok(h.tools.freehand_context);
  assert.match(await h.run("status"), /preset=raw;/);
});

test("switching between exact model configs with the same base still reapplies feature values", async (t) => {
  const config = { agents: "main=native" };
  config.targetConfigs = withTargetConfig(
    config,
    { kind: "model", id: `${model.provider}/${model.id}` },
    { base: "freehand", overrides: { compaction: "native" } },
  );
  config.targetConfigs = withTargetConfig(
    config,
    { kind: "model", id: `${model.provider}/alternate` },
    { base: "freehand", overrides: { compaction: "last-resort" } },
  );
  const h = makeHarness(t, { agent: { kind: "main" }, config });
  await h.start();
  assert.match(await h.run("status"), /presetSource=model-config.*compaction=native/);
  h.ctx.model = { ...model, id: "alternate" };
  await h.before({ systemPrompt: ["base"] });
  assert.match(await h.run("status"), /presetSource=model-config .*alternate.*compaction=last-resort/);
});
