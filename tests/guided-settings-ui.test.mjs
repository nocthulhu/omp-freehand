import assert from "node:assert/strict";
import test from "node:test";
import { PRESET_SPECTRUM, SETTINGS_SCHEMA, parseCustomPresets } from "../src/settings.ts";
import { SETTING_DOCS } from "../src/setting-docs.ts";
import {
  PRESET_SECTIONS,
  buildTargetReviewLines,
  chooseSettingsPage,
  choosePresetByGoal,
  configEditorField,
  controlCenter,
  manageTargetConfigs,
  nativeSettingsForm,
  targetEditorPresets,
} from "../src/ui.ts";

// Scripted OMP UI. `pick` answers select with an option (undefined cancels); `confirm` answers the
// confirmation and is left off to model a host without one. Every call is recorded in order, so any
// unexpected notify or status write shows up in the call list.
function scriptedUI({ pick, confirm } = {}) {
  const calls = [];
  const ui = {
    select: async (title, options) => {
      calls.push({ method: "select", title, options });
      return pick?.(options);
    },
    notify: (message, level) => calls.push({ method: "notify", message, level }),
    setStatus: (key, value) => calls.push({ method: "setStatus", key, value }),
  };
  if (confirm)
    ui.confirm = async (title, message) => {
      calls.push({ method: "confirm", title, message });
      return confirm(title, message);
    };
  return { ctx: { hasUI: true, ui }, calls };
}
const pickMatching = (pattern) => (options) => options.find((option) => pattern.test(option));
const methodsOf = (calls) => calls.map((call) => call.method);
const GOALS = PRESET_SPECTRUM.map((preset) => [new RegExp(`\\(${preset}\\) —`), preset]);

const LANDING = [
  "Targets — configure a Model or Role",
  "Presets — built-in and saved combinations",
  "Advanced — routing rules & saved settings",
  "Explain the current session",
  "Try a preset for this session",
];
test("settings entry maps each v1 page choice to its action", async () => {
  const pages = [
    [/^Targets — configure a Model or Role/, "configs"],
    [/^Presets — built-in and saved combinations/, "presets"],
    [/^Advanced — routing rules & saved settings/, "advanced"],
    [/^Explain the current session/, "explain"],
    [/^Try a preset for this session/, "guide"],
  ];
  for (const [pattern, page] of pages) {
    const { ctx, calls } = scriptedUI({ pick: pickMatching(pattern) });
    assert.equal(await chooseSettingsPage(ctx), page);
    assert.deepEqual(methodsOf(calls), ["select"]);
  }
});
test("the settings landing contains only Targets, Presets, Advanced, Explain, and Try a preset", async () => {
  const { ctx, calls } = scriptedUI({
    pick: (options) => {
      assert.deepEqual(options, LANDING);
      return undefined;
    },
  });
  assert.equal(await chooseSettingsPage(ctx), undefined);
  assert.deepEqual(methodsOf(calls), ["select"]);
  assert.ok(!LANDING.some((label) => /My config|Edit current model|Defaults and advanced settings/.test(label)));
});

test("cancelled or headless settings and goal pickers return nothing", async () => {
  assert.equal(await chooseSettingsPage(scriptedUI({ pick: () => undefined }).ctx), undefined);
  const headless = {
    hasUI: false,
    ui: {
      select: async () => {
        throw new Error("picker opened without an interactive UI");
      },
      confirm: async () => {
        throw new Error("confirmation asked without an interactive UI");
      },
    },
  };
  assert.equal(await chooseSettingsPage(headless), undefined);
  assert.equal(await choosePresetByGoal(headless, "stock"), undefined);
});

test("the goal picker covers all 13 built-ins, including unchained, through Full OMP", async () => {
  assert.equal(GOALS.length, 13);
  assert.equal(GOALS[0][1], "unchained");
  assert.equal(GOALS.at(-1)[1], "stock");
  assert.deepEqual(
    GOALS.map(([, preset]) => preset),
    [...PRESET_SPECTRUM],
  );
  for (const [pattern, preset] of GOALS) {
    const { ctx, calls } = scriptedUI({ pick: pickMatching(pattern), confirm: () => true });
    assert.equal(await choosePresetByGoal(ctx, "freehand (global)"), preset);
    assert.deepEqual(methodsOf(calls), ["select", "confirm"]);
  }
});

test("confirmation shows the chosen preset, the current setting and how to restore routing", async () => {
  const current = "native (global) · tools: native, prompt: normal";
  for (const [pattern, preset] of GOALS) {
    const { ctx, calls } = scriptedUI({ pick: pickMatching(pattern), confirm: () => true });
    await choosePresetByGoal(ctx, current);
    const [picker, confirmation] = calls;
    assert.ok(picker.title.includes(current));
    assert.ok(confirmation.message.includes(current));
    assert.ok(confirmation.message.includes(SETTING_DOCS.preset.choices[preset].detail));
    for (const other of GOALS.map(([, name]) => name).filter((name) => name !== preset))
      assert.ok(
        !confirmation.message.includes(SETTING_DOCS.preset.choices[other].detail),
        `${other} detail shown in the ${preset} confirmation`,
      );
    assert.match(confirmation.message, /This session only/);
    assert.match(confirmation.message, /\/freehand preset auto/);
  }
});

test("declining the confirmation applies nothing", async () => {
  const { ctx, calls } = scriptedUI({ pick: pickMatching(/^Pure Freehand/), confirm: () => false });
  assert.equal(await choosePresetByGoal(ctx, "stock"), undefined);
  assert.deepEqual(methodsOf(calls), ["select", "confirm"]);
});

test("cancelling the goal picker asks no confirmation", async () => {
  const { ctx, calls } = scriptedUI({ pick: () => undefined, confirm: () => true });
  assert.equal(await choosePresetByGoal(ctx, "stock"), undefined);
  assert.deepEqual(methodsOf(calls), ["select"]);
});

test("a host without a confirmation dialog never applies a goal preset", async () => {
  const { ctx, calls } = scriptedUI({ pick: pickMatching(/^Native/) });
  assert.equal(await choosePresetByGoal(ctx, "stock"), undefined);
  assert.deepEqual(methodsOf(calls), ["select"]);
});

test("control center routes settings and the session preset paths", async () => {
  const routes = [
    [/^Settings workspace — targets, presets, advanced$/, "settings"],
    [/^Change session preset$/, "preset"],
    [/^Try a preset for this session$/, "guide"],
  ];
  for (const [pattern, command] of routes) {
    const runs = [];
    const ctx = { hasUI: true, ui: { select: async (_title, options) => pickMatching(pattern)(options) } };
    await controlCenter(ctx, (next) => runs.push(next), { profile: "context", promptMode: "normal" });
    assert.deepEqual(runs, [command]);
  }
});
test("control center exposes the six session commands with their exact actions", async () => {
  const routes = [
    [/^Meter details —/, "meter details"],
    [/^Edit transcript —/, "transcript edit"],
    [/^Summarize transcript range —/, "transcript range"],
    [/^Review transcript rollback —/, "transcript rollback"],
    [/^Completion check —/, "completion"],
  ];
  for (const [pattern, command] of routes) {
    const { ctx, calls } = scriptedUI({ pick: pickMatching(pattern) });
    const runs = [];
    await controlCenter(ctx, (next) => runs.push(next), { profile: "freehand", promptMode: "normal" });
    assert.deepEqual(runs, [command]);
    assert.deepEqual(methodsOf(calls), ["select"]);
  }
});

// Config editor on the native rows UI: ui.custom hands the factory a host, theme and done.
const KEY = { tab: "\t", backtab: "\x1b[Z", down: "\x1b[B", enter: "\r", esc: "\x1b" };
const parseDefinition = (text) => parseCustomPresets(`working=${text}`).get("working");
function customEditor() {
  const editor = { component: undefined };
  editor.ready = new Promise((resolve) => {
    editor.opened = resolve;
  });
  editor.custom = (factory, options) => {
    editor.options = options;
    return new Promise((resolve) => {
      editor.component = factory(
        { size: () => ({ columns: 100, rows: 34 }), requestRender: () => {} },
        { fg: (_color, text) => text, bold: (text) => text },
        {},
        resolve,
      );
      editor.opened(editor.component);
    });
  };
  editor.press = (...keys) => {
    for (const key of keys) editor.component.handleInput(key);
  };
  return editor;
}
const editorOpened = (editor, pending) =>
  Promise.race([
    editor.ready,
    pending.then((result) => {
      throw new Error(`the editor did not open (${JSON.stringify(result)})`);
    }),
  ]);
const TARGET_PREFS = {
  preset: "inherit",
  agents: "main",
  models: "",
  customPresets: "spare=guided",
  targetConfigs: JSON.stringify({ model: { "test/other": "balanced" }, role: { smol: "guided" } }),
};
const INVENTORY = { models: ["test/model", "test/other"], roles: ["smol"], roleModels: { smol: "test/model" } };
test("a model editor review returns exactly that model config, shows its preset badge and Model > Role precedence, and leaves other targets alone", async () => {
  const { ctx, calls } = scriptedUI({ pick: pickMatching(/^test\/model \[routing\]/) });
  const editor = customEditor();
  ctx.ui.custom = editor.custom;
  const pending = manageTargetConfigs(ctx, TARGET_PREFS, INVENTORY, "model");
  await editorOpened(editor, pending);
  editor.press(
    KEY.tab,
    KEY.tab,
    KEY.tab,
    KEY.down,
    KEY.down,
    KEY.enter,
    "4",
    KEY.enter,
    KEY.backtab,
    KEY.enter,
    KEY.down,
    KEY.enter,
    "s",
  );
  const review = editor.component.render(100).join("\n");
  assert.match(review, /Only model test\/model changes/);
  assert.match(
    review,
    /Role config @smol is not used on this model: a model config outranks role configs \(they do not\s+merge\)\./,
  );
  assert.match(review, /a model config takes precedence over a role config \(they do not merge\)/);
  editor.press(KEY.enter);
  const result = await pending;
  assert.equal(result.confirmed, true);
  assert.equal(result.kind, "save");
  assert.equal(result.title, "Save config for model test/model");
  assert.match(result.review, /Only model test\/model changes/);
  assert.match(result.review, /a model config takes precedence over a role config \(they do not merge\)/);
  assert.deepEqual(
    result.steps.map((step) => step.key),
    ["targetConfigs"],
  );
  const saved = JSON.parse(result.steps[0].value);
  assert.deepEqual(saved.role, { smol: "guided" });
  assert.equal(saved.model["test/other"], "balanced");
  assert.deepEqual(parseDefinition(saved.model["test/model"]), {
    base: "native",
    overrides: { telemetryInterval: 4, compaction: "native" },
  });
  assert.deepEqual(methodsOf(calls), ["select"]);
});
test("copy as preset from the model editor is a separate library save, and the target config is not written", async () => {
  const { ctx, calls } = scriptedUI({ pick: pickMatching(/^test\/model \[routing\]/) });
  ctx.ui.input = async () => "portable-model";
  const editor = customEditor();
  ctx.ui.custom = editor.custom;
  const pending = manageTargetConfigs(ctx, TARGET_PREFS, INVENTORY, "model");
  await editorOpened(editor, pending);
  editor.press(KEY.tab, KEY.tab, KEY.tab, KEY.down, KEY.down, KEY.enter, "4", KEY.enter, "c");
  const result = await pending;
  assert.equal(result.kind, "save");
  assert.equal(result.title, "Save preset portable-model");
  assert.deepEqual(
    result.steps.map((step) => step.key),
    ["customPresets"],
  );
  const library = parseCustomPresets(result.steps[0].value);
  assert.deepEqual(library.get("spare"), { base: "guided", overrides: {} });
  assert.equal(library.get("portable-model").base, "native");
  assert.equal(library.get("portable-model").overrides.telemetryInterval, 4);
  assert.deepEqual(methodsOf(calls), ["select"]);
});
const PRECEDENCE_NOTE =
  /When\s+both\s+match,\s+a\s+model\s+config\s+takes\s+precedence\s+over\s+a\s+role\s+config\s+\(they\s+do\s+not\s+merge\),\s+including\s+after\s+a\s+fallback\./;
test("role target editor reviews Model > Role precedence and shows its bound model and matching preset badge", async () => {
  const prefs = {
    ...TARGET_PREFS,
    targetConfigs: JSON.stringify({ model: { "test/model": "freehand" }, role: { smol: "guided" } }),
  };
  const { ctx, calls } = scriptedUI({ pick: pickMatching(/^smol → test\/model \[spare\]/) });
  const editor = customEditor();
  ctx.ui.custom = editor.custom;
  const pending = manageTargetConfigs(ctx, prefs, INVENTORY, "role");
  await editorOpened(editor, pending);
  editor.press(
    KEY.tab,
    KEY.tab,
    KEY.tab,
    KEY.down,
    KEY.down,
    KEY.enter,
    "4",
    KEY.enter,
    KEY.backtab,
    KEY.enter,
    KEY.down,
    KEY.enter,
    "s",
  );
  const review = editor.component.render(100).join("\n");
  assert.match(
    review,
    /The model config for test\/model outranks this role config on that model \(they do not\s+merge\)\./,
  );
  assert.match(review, PRECEDENCE_NOTE);
  editor.press(KEY.enter);
  const result = await pending;
  assert.equal(result.kind, "save");
  assert.equal(result.title, "Save config for role smol");
  assert.match(
    result.review,
    /The model config for test\/model outranks this role config on that model \(they do not\s+merge\)\./,
  );
  assert.match(result.review, PRECEDENCE_NOTE);
  assert.deepEqual(calls[0].options, ["smol → test/model [spare]"]);
  assert.deepEqual(
    result.steps.map((step) => step.key),
    ["targetConfigs"],
  );
});
test("Esc in the model editor saves nothing", async () => {
  const { ctx, calls } = scriptedUI({ pick: pickMatching(/^test\/model \[routing\]/) });
  const editor = customEditor();
  ctx.ui.custom = editor.custom;
  const pending = manageTargetConfigs(ctx, TARGET_PREFS, INVENTORY, "model");
  await editorOpened(editor, pending);
  editor.press(KEY.tab, KEY.tab, KEY.tab, KEY.down, KEY.down, KEY.enter, "4", KEY.enter, KEY.esc);
  assert.match(editor.component.render(100).join("\n"), /Keep editing \(stay\)/);
  assert.match(editor.component.render(100).join("\n"), /Discard changes/);
  editor.press(KEY.down, KEY.down, KEY.enter);
  assert.equal(await pending, undefined);
  assert.deepEqual(methodsOf(calls), ["select"]);
});

test("RPC reset to routing uses the workspace review wording and removes only that exact config", async () => {
  const { ctx, calls } = scriptedUI({
    pick: (options) =>
      options.includes("Reset to routing") ? "Reset to routing" : options.find((option) => option.startsWith("smol →")),
  });
  const result = await manageTargetConfigs(ctx, TARGET_PREFS, INVENTORY, "role");
  assert.equal(result?.title, "Reset role smol to routing");
  assert.match(
    result?.review ?? "",
    /Remove this exact configuration\. The target falls back to Models and Agents rules, and runs stock OMP when none assigns a preset\./,
  );
  assert.match(result?.review ?? "", /Only role smol changes\./);
  assert.doesNotMatch(result?.review ?? "", /inherit/i);
  assert.deepEqual(
    result?.steps.map((step) => step.key),
    ["targetConfigs"],
  );
  const saved = JSON.parse(result?.steps[0].value ?? "{}");
  assert.deepEqual(saved.role, {});
  assert.deepEqual(saved.model, { "test/other": "balanced" });
  assert.deepEqual(methodsOf(calls), ["select", "select"]);
});

// ---- Freehand reminders: one section in both editors, policy in previews/reviews ----
const REMINDER_KEYS = [
  "progressUpdates",
  "progressSilentTurns",
  "progressSilentSeconds",
  "progressMaxReminders",
  "contextReminders",
  "contextReminderInterval",
  "contextReminderRepeat",
];
test("the Reminders section sits after Telemetry and before OMP behavior in the preset editor, with the seven keys in order", () => {
  const names = PRESET_SECTIONS.map((section) => section.name);
  const at = names.indexOf("Reminders");
  assert.ok(at > 0, `sections: ${names.join(", ")}`);
  assert.equal(names[at - 1], "Telemetry & display");
  assert.equal(names[at + 1], "OMP behavior");
  assert.deepEqual(PRESET_SECTIONS[at].keys, [...REMINDER_KEYS]);
  assert.equal(names.filter((name) => name === "Reminders").length, 1);
});

test("the native Reminders form shows only the seven Freehand fields and distinguishes OMP todo reminders and cues", () => {
  const section = PRESET_SECTIONS.find((item) => item.name === "Reminders");
  const values = Object.fromEntries(Object.entries(SETTINGS_SCHEMA).map(([key, field]) => [key, field.default]));
  const html = nativeSettingsForm(values, section);
  assert.match(html, /<h2>Freehand · Reminders<\/h2>/);
  for (const key of REMINDER_KEYS) assert.match(html, new RegExp(`name="${key}" id="omp-freehand-${key}"`), key);
  assert.doesNotMatch(html, /name="reminders"/);
  assert.match(html, /OMP todo reminders \(OMP behavior\).*policy cues \(Context editing\)/);
  assert.match(html, /extra inference/);
  assert.match(html, /name="progressSilentSeconds"[^>]*min="1" max="600" step="1"/);
  const all = nativeSettingsForm(values);
  for (const key of REMINDER_KEYS) assert.match(all, new RegExp(`name="${key}"`), `all-settings form missing ${key}`);
});

test("the preset confirmation states the reminder policy and cadence for every built-in", async () => {
  const progressOn = new Set(["freehand", "freehand-core", "freehand-omp", "balanced", "guided"]);
  const contextAdaptive = new Set([
    "freehand",
    "freehand-core",
    "freehand-omp",
    "raw",
    "headless",
    "worker",
    "guided",
    "balanced",
    "native",
  ]);
  const contextPeriodic = { autonomous: 16, lite: 8 };
  for (const preset of PRESET_SPECTRUM) {
    const { ctx, calls } = scriptedUI({ pick: pickMatching(new RegExp(`\\(${preset}\\) —`)), confirm: () => true });
    await choosePresetByGoal(ctx, "stock");
    const message = calls[1].message;
    if (preset === "stock") {
      assert.match(message, /^Reminders: none\b/m, preset);
      continue;
    }
    assert.match(
      message,
      progressOn.has(preset)
        ? /Reminders: Progress updates On\b.*\b5 silent responses\b.*\b3 reminders\b/
        : /Reminders: Progress updates Off\b/,
      preset,
    );
    assert.match(
      message,
      contextAdaptive.has(preset)
        ? /Context reminders Adaptive:/
        : contextPeriodic[preset]
          ? new RegExp(`Context reminders Periodic: every ${contextPeriodic[preset]} tool rounds\.`)
          : /Context reminders Off\./,
      preset,
    );
    assert.match(message, /Separate from OMP todo reminders and policy cues\./, preset);
  }
});

test("preset picker details carry each base reminder policy, including saved custom presets", () => {
  const presets = targetEditorPresets(
    { customPresets: "spare=guided+contextReminders:periodic+contextReminderInterval:9" },
    true,
  );
  const byLabel = {};
  for (const preset of presets) byLabel[preset.label] = preset;
  const guided = presets.find(
    (preset) =>
      typeof preset.config === "object" && preset.config.base === "guided" && preset.label.includes("built-in"),
  );
  assert.match(guided.detail, /Reminders: Progress updates On/);
  assert.match(guided.detail, /Context reminders Adaptive:/);
  const freehand = presets.find((preset) => preset.label.includes("(freehand)"));
  assert.match(freehand.detail, /Reminders: Progress updates On/);
  assert.match(freehand.detail, /Context reminders Adaptive:/);
  const stock = presets.find((preset) => preset.config === "stock");
  assert.match(stock.detail, /Reminders: none in Full OMP\./);
  assert.match(byLabel.spare.detail, /Context reminders Periodic\b.*\b9 tool rounds\b/);
});

test("target editor fields show resolved reminder bases, ranges and inactive cadence help", () => {
  const guided = { base: "guided", overrides: {} };
  const progress = configEditorField("progressUpdates", guided);
  assert.equal(progress.base.label, "On · default");
  assert.deepEqual(
    progress.choices.map((choice) => choice.value),
    ["on", "off"],
  );
  const context = configEditorField("contextReminders", guided);
  assert.equal(context.base.label, "Adaptive · default");
  assert.deepEqual(
    context.choices.map((choice) => choice.value),
    ["off", "adaptive", "periodic"],
  );
  assert.deepEqual(configEditorField("progressSilentSeconds", guided).range, {
    min: 1,
    max: 600,
    step: 1,
    defaultValue: 60,
  });
  assert.deepEqual(configEditorField("progressSilentTurns", guided).range, {
    min: 1,
    max: 128,
    step: 1,
    defaultValue: 5,
  });
  assert.deepEqual(configEditorField("progressMaxReminders", guided).range, {
    min: 1,
    max: 10,
    step: 1,
    defaultValue: 3,
  });
  assert.deepEqual(configEditorField("contextReminderInterval", guided).range, {
    min: 1,
    max: 128,
    step: 1,
    defaultValue: 16,
  });
  assert.deepEqual(configEditorField("contextReminderRepeat", guided).range, {
    min: 0,
    max: 128,
    step: 1,
    defaultValue: 12,
  });
  const native = { base: "native", overrides: {} };
  assert.equal(configEditorField("progressUpdates", native).base.label, "Off · default");
  assert.match(
    configEditorField("progressSilentTurns", native).help,
    /^Inactive now\. Applies when Progress updates are On\. /,
  );
  assert.match(
    configEditorField("contextReminderInterval", guided).help,
    /^Inactive now\. Applies when Context reminders are Periodic\. /,
  );
  assert.match(
    configEditorField("contextReminderRepeat", { base: "lite", overrides: {} }).help,
    /^Inactive now\. Applies when Context reminders are Adaptive\. /,
  );
  assert.doesNotMatch(
    configEditorField("progressSilentTurns", { base: "native", overrides: { progressUpdates: "on" } }).help,
    /^Inactive now/,
  );
  assert.doesNotMatch(
    configEditorField("contextReminderInterval", { base: "native", overrides: { contextReminders: "periodic" } }).help,
    /^Inactive now/,
  );
  assert.doesNotMatch(
    configEditorField("contextReminderRepeat", { base: "native", overrides: { contextReminders: "adaptive" } }).help,
    /^Inactive now/,
  );
});

test("a target review states the effective reminder policy for the saved definition", () => {
  const lines = buildTargetReviewLines(
    { preset: "inherit", agents: "main" },
    { kind: "model", id: "test/model" },
    undefined,
    { base: "native", overrides: {} },
    { base: "guided", overrides: { contextReminders: "periodic", contextReminderInterval: 9 } },
  );
  const text = lines.join("\n");
  assert.match(text, /^Reminders: Progress updates On\b.*\b5 silent responses\b.*\b3 reminders\b/m);
  assert.match(text, /Context reminders Periodic\b.*\b9 tool rounds\b/);
});
