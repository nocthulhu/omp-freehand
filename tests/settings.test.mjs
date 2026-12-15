import assert from "node:assert/strict";
import test from "node:test";
import {
  SETTINGS_SCHEMA,
  DEFAULT_UI,
  PRESETS,
  PRESET_SPECTRUM,
  validateNativePreferences,
  effectiveUi,
  resolvePreferences,
  resolveModeSettings,
  resolveReminderSettings,
  effectiveSettingValue,
  presetBaseValue,
  inactiveSettings,
  parseCustomPresets,
  parseAgentScope,
  parseModelRules,
  sessionPreset,
  resolvedPresetPreferences,
  withTargetConfig,
  nativeOmpCommand,
} from "../src/settings.ts";
import { nativeSettingsForm, editNativeSettings, controlCenter } from "../src/ui.ts";
const defaults = () => Object.fromEntries(Object.entries(SETTINGS_SCHEMA).map(([key, field]) => [key, field.default]));
const selectValues = (html, name) => {
  const block = String(html).match(new RegExp(`<select[^>]*name="${name}"[^>]*>[\\s\\S]*?</select>`, "i"));
  assert(block, `select ${name}`);
  return [...block[0].matchAll(/<option[^>]*value="([^"]*)"/gi)].map((match) => match[1]);
};
const numberInput = (html, name) => {
  const tag = String(html).match(new RegExp(`<input[^>]*name="${name}"[^>]*>`, "i"));
  assert(tag, `number input ${name}`);
  return Object.fromEntries(
    [...tag[0].matchAll(/\s([^\s=/>]+)(?:\s*=\s*"([^"]*)")?/g)].map((match) => [match[1], match[2] ?? ""]),
  );
};

test("schema accepts every new value and rejects malformed values", () => {
  const valid = {
    promptMode: "descriptive",
    promptProjectContext: false,
    skillMode: "off",
    cues: "off",
    telemetry: "meter",
    contextAccess: "both",
    transcriptScope: "full",
    compaction: "freehand",
    compactionReserve: 99,
    reminders: "off",
    ttsr: "off",
    intentTracing: "off",
    bashOutput: "raw",
    autoPrune: "off",
    meterStyle: "freehand",
    editTiming: "cache-aware",
    progressUpdates: "on",
    progressSilentTurns: 1,
    progressSilentSeconds: 600,
    progressMaxReminders: 10,
    contextReminders: "periodic",
    contextReminderInterval: 128,
  };
  const accepted = validateNativePreferences(valid);
  assert.equal(accepted.status, "native");
  assert.deepEqual(accepted.preferences, valid);
  assert.deepEqual(accepted.ignored, []);
  assert.equal(validateNativePreferences({ compactionReserve: 50 }).preferences.compactionReserve, 50);
  const rejected = {
    promptMode: "descriptive-ish",
    promptProjectContext: "yes",
    skillMode: "some",
    cues: "maybe",
    telemetry: "metered",
    contextAccess: "all",
    transcriptScope: "unsafe",
    compaction: "early",
    compactionReserve: 100,
    reminders: "maybe",
    ttsr: "auto",
    intentTracing: "sometimes",
    bashOutput: "minified",
    autoPrune: "always",
    meterStyle: "bars",
    editTiming: "later",
    progressUpdates: "sometimes",
    progressSilentTurns: 0,
    progressSilentSeconds: 601,
    progressMaxReminders: 11,
    contextReminders: "sometimes",
    contextReminderInterval: 129,
  };
  const result = validateNativePreferences(rejected);
  assert.equal(result.status, "native");
  assert.deepEqual(result.ignored.sort(), Object.keys(rejected).sort());
  assert.deepEqual(result.preferences, {});
  assert.deepEqual(validateNativePreferences({ compactionReserve: 49 }).ignored, ["compactionReserve"]);
  assert.deepEqual(validateNativePreferences({ compactionReserve: 2.5 }).ignored, ["compactionReserve"]);
  for (const value of ["inherit", "on", "off"])
    assert.deepEqual(validateNativePreferences({ cues: value }).preferences, { cues: value });
  assert.deepEqual(validateNativePreferences({ contextReminders: "adaptive" }).preferences, {
    contextReminders: "adaptive",
  });
  assert.deepEqual(validateNativePreferences({ progressSilentTurns: 2.5 }).ignored, ["progressSilentTurns"]);
  assert.deepEqual(validateNativePreferences({ progressSilentSeconds: "60" }).ignored, ["progressSilentSeconds"]);
  assert.deepEqual(validateNativePreferences({ progressMaxReminders: "3" }).ignored, ["progressMaxReminders"]);
  assert.deepEqual(validateNativePreferences({ contextReminderInterval: 0 }).ignored, ["contextReminderInterval"]);
  assert.deepEqual(validateNativePreferences({ skillMode: "compact", mcpMode: "lazy" }).preferences, {
    skillMode: "compact",
    mcpMode: "lazy",
  });
  assert.equal(resolvePreferences({ skillMode: "compact" }).skillMode, "compact");
  assert.equal(resolvePreferences({ mcpMode: "lazy" }).mcpMode, "lazy");
  assert.deepEqual(validateNativePreferences({ mcpMode: "strict" }).preferences, { mcpMode: "strict" });
  assert.equal(resolvePreferences({ mcpMode: "strict" }).mcpMode, "strict");
  assert.deepEqual(validateNativePreferences({ editTiming: "cold-only" }).preferences, {
    editTiming: "cold-only",
  });
  assert.equal(resolvePreferences({ editTiming: "cold-only" }).editTiming, "cold-only");
  for (const mediaEdits of ["drop", "off"]) {
    assert.deepEqual(validateNativePreferences({ mediaEdits }).preferences, { mediaEdits });
    assert.equal(resolvePreferences({ mediaEdits }).mediaEdits, mediaEdits);
  }
  assert.deepEqual(validateNativePreferences({ mediaEdits: "bogus" }).ignored, ["mediaEdits"]);
  assert.deepEqual(validateNativePreferences({ mediaEdits: "bogus" }).preferences, {});
  const parsedTiming = parseCustomPresets("mine=balanced+editTiming:cold-only+mediaEdits:off");
  assert.equal(parsedTiming.get("mine").base, "balanced");
  assert.deepEqual(parsedTiming.get("mine").overrides, { editTiming: "cold-only", mediaEdits: "off" });
  assert.ok("error" in parseCustomPresets("mine=guided+mediaEdits:bogus"));
  const routedTiming = resolvedPresetPreferences(
    { customPresets: "mine=balanced+editTiming:cold-only+mediaEdits:off" },
    { preset: "mine", source: "agent", rule: "main" },
  );
  assert.equal(resolvePreferences(routedTiming).editTiming, "cold-only");
  assert.equal(resolvePreferences(routedTiming).mediaEdits, "off");
});
test("presets freehand and freehand-core map to the documented runtime shape", () => {
  const unchained = resolvePreferences({ preset: "unchained" });
  assert.equal(unchained.skillMode, "off");
  assert.equal(unchained.mcpMode, "native");
  assert.equal(unchained.transcriptScope, "full");
  assert.equal(unchained.autoPrune, "off");
  assert.equal(unchained.cues, "off");
  const freehand = resolvePreferences({ preset: "freehand" });
  assert.equal(freehand.profile, "bash");
  assert.equal(freehand.skillMode, "catalog");
  assert.equal(freehand.mcpMode, "native");
  assert.equal(freehand.compactionMode, "freehand");
  assert.equal(freehand.ttsr, "off");
  assert.equal(freehand.intentTracing, "off");
  assert.equal(freehand.bashOutput, "raw");
  assert.equal(resolveModeSettings({ preset: "freehand" }).autoPrune, "native");
  assert.equal(freehand.meterStyle, "freehand");
  assert.equal(resolveModeSettings({ preset: "freehand" }).editTiming, "immediate");
  assert.equal(freehand.promptMode, "descriptive");
  assert.equal(resolveModeSettings({ preset: "freehand" }).meter, true);
  assert.equal(freehand.cues, "on");
  assert.equal(freehand.contextAccess, "file");
  assert.equal(resolveModeSettings({ preset: "freehand" }).transcriptScope, "safe");
  const core = resolvePreferences({ preset: "freehand-core" });
  assert.equal(core.profile, "hybrid");
  assert.equal(core.contextAccess, "both");
  assert.equal(core.skillMode, "compact");
  assert.equal(core.mcpMode, "lazy");
  assert.equal(resolveModeSettings({ preset: "freehand-core" }).compactionReserve, 95);
  assert.deepEqual(resolvePreferences({}), {
    ...resolveModeSettings({}),
    profile: "context",
    promptMode: "normal",
    skillMode: "native",
    memoryMode: "native",
    mcpMode: "native",
    autoTelemetry: false,
  });
});

test("built-in presets pin skillMode and mcpMode", () => {
  const expected = {
    unchained: ["off", "native"],
    freehand: ["catalog", "native"],
    "freehand-core": ["compact", "lazy"],
    "freehand-omp": ["compact", "lazy"],
    raw: ["compact", "lazy"],
    autonomous: ["compact", "lazy"],
    headless: ["compact", "lazy"],
    lite: ["off", "lazy"],
    worker: ["compact", "lazy"],
    balanced: ["compact", "native"],
    guided: ["native", "native"],
    native: ["native", "native"],
  };
  for (const [preset, [skillMode, mcpMode]] of Object.entries(expected)) {
    const resolved = resolvePreferences({ preset });
    assert.equal(resolved.skillMode, skillMode, preset);
    assert.equal(resolved.mcpMode, mcpMode, preset);
  }
});

test("freehand-omp, headless, lite and worker resolve to their stated settings and work as custom bases", () => {
  const resolved = (preset) => resolvePreferences({ preset });
  const freehandOmp = resolved("freehand-omp");
  assert.equal(freehandOmp.profile, "context");
  assert.equal(freehandOmp.promptMode, "freehand");
  assert.equal(freehandOmp.skillMode, "compact");
  assert.equal(freehandOmp.mcpMode, "lazy");
  assert.equal(freehandOmp.memoryMode, "native");
  assert.equal(freehandOmp.telemetry, "meter");
  assert.equal(freehandOmp.cues, "on");
  assert.equal(freehandOmp.contextAccess, "both");
  assert.equal(resolveModeSettings({ preset: "freehand-omp" }).transcriptScope, "safe");
  assert.equal(freehandOmp.compactionMode, "native");
  assert.equal(freehandOmp.reminders, "native");
  assert.equal(freehandOmp.ttsr, "native");
  assert.equal(freehandOmp.intentTracing, "native");
  assert.equal(freehandOmp.bashOutput, "native");
  assert.equal(freehandOmp.editTiming, "cache-aware");
  assert.deepEqual(resolveReminderSettings({ preset: "freehand-omp" }), {
    progressUpdates: "on",
    progressSilentTurns: 5,
    progressSilentSeconds: 60,
    progressMaxReminders: 3,
    contextReminders: "adaptive",
    contextReminderInterval: 16,
    contextReminderRepeat: 12,
  });
  const headless = resolved("headless");
  assert.equal(headless.profile, "context");
  assert.equal(headless.promptMode, "freehand");
  assert.equal(headless.skillMode, "compact");
  assert.equal(headless.mcpMode, "lazy");
  assert.equal(headless.memoryMode, "native");
  assert.equal(headless.autoTelemetry, false);
  assert.equal(headless.cues, "off");
  assert.equal(resolveModeSettings({ preset: "headless" }).contextAccess, "tool");
  assert.equal(resolveModeSettings({ preset: "headless" }).compactionMode, "native");
  assert.equal(headless.editTiming, "cache-aware");
  assert.equal(resolveModeSettings({ preset: "headless" }).meter, false);
  assert.equal(effectiveSettingValue({ preset: "headless" }, "telemetry"), "manual");
  assert.equal(resolveReminderSettings({ preset: "headless" }).progressUpdates, "off");
  assert.equal(resolveReminderSettings({ preset: "headless" }).contextReminders, "adaptive");
  const lite = resolved("lite");
  assert.equal(lite.profile, "hybrid");
  assert.equal(presetBaseValue("lite", "toolProfile"), "hybrid");
  assert.equal(lite.promptMode, "minimal");
  assert.equal(lite.skillMode, "off");
  assert.equal(lite.mcpMode, "lazy");
  assert.equal(lite.memoryMode, "lean");
  assert.equal(lite.autoTelemetry, false);
  assert.equal(lite.cues, "off");
  assert.equal(resolveModeSettings({ preset: "lite" }).contextAccess, "tool");
  assert.equal(resolveModeSettings({ preset: "lite" }).compactionMode, "native");
  assert.equal(resolveModeSettings({ preset: "lite" }).reminders, "native");
  assert.equal(resolveModeSettings({ preset: "lite" }).ttsr, "native");
  assert.equal(resolveReminderSettings({ preset: "lite" }).progressUpdates, "off");
  assert.equal(resolveReminderSettings({ preset: "lite" }).contextReminders, "periodic");
  assert.equal(resolveReminderSettings({ preset: "lite" }).contextReminderInterval, 8);
  const worker = resolved("worker");
  assert.equal(worker.profile, "context");
  assert.equal(worker.promptMode, "minimal");
  assert.equal(worker.skillMode, "compact");
  assert.equal(worker.mcpMode, "lazy");
  assert.equal(worker.memoryMode, "lean");
  assert.equal(worker.autoTelemetry, false);
  assert.equal(worker.cues, "off");
  assert.equal(resolveModeSettings({ preset: "worker" }).contextAccess, "tool");
  assert.equal(resolveModeSettings({ preset: "worker" }).compactionMode, "native");
  assert.equal(resolveReminderSettings({ preset: "worker" }).progressUpdates, "off");
  assert.equal(resolveReminderSettings({ preset: "worker" }).contextReminders, "off");
  for (const base of ["freehand-omp", "headless", "lite", "worker"]) {
    assert.equal(parseCustomPresets(`mine=${base}`).get("mine").base, base, base);
    assert.ok("error" in parseCustomPresets(`${base}=freehand`), `${base} is a reserved custom name`);
  }
});
test("resolveModeSettings has documented defaults, explicit values and preset values", () => {
  assert.deepEqual(resolveModeSettings({}), {
    cues: "on",
    meter: false,
    meterStyle: "percent",
    editTiming: "immediate",
    mediaEdits: "drop",
    contextAccess: "tool",
    transcriptScope: "safe",
    compactionMode: "native",
    compactionReserve: 95,
    promptProjectContext: true,
    reminders: "native",
    ttsr: "native",
    intentTracing: "native",
    bashOutput: "native",
    autoPrune: "native",
  });
  assert.deepEqual(
    resolveModeSettings({
      cues: "off",
      telemetry: "meter",
      contextAccess: "file",
      transcriptScope: "full",
      compaction: "last-resort",
      compactionReserve: 50,
      promptProjectContext: false,
    }),
    {
      cues: "off",
      meter: true,
      meterStyle: "percent",
      editTiming: "immediate",
      mediaEdits: "drop",
      contextAccess: "file",
      transcriptScope: "full",
      compactionMode: "last-resort",
      compactionReserve: 50,
      promptProjectContext: false,
      reminders: "native",
      ttsr: "native",
      intentTracing: "native",
      bashOutput: "native",
      autoPrune: "native",
    },
  );
  assert.equal(resolveModeSettings({ preset: "freehand" }).compactionMode, "freehand");
  assert.equal(resolveModeSettings({ preset: "freehand" }).meter, true);
  assert.equal(resolveModeSettings({ preset: "freehand" }).reminders, "off");
  assert.equal(resolveModeSettings({ preset: "freehand" }).cues, "on");
  assert.equal(resolveModeSettings({ preset: "freehand" }).contextAccess, "file");
  assert.equal(resolveModeSettings({ preset: "freehand-core" }).contextAccess, "both");
  assert.equal(resolveModeSettings({ preset: "freehand-core" }).reminders, "off");
  assert.deepEqual(effectiveUi({}), DEFAULT_UI);
  assert.equal(effectiveUi({ telemetry: "meter" }).meter, true);
  assert.equal(effectiveUi({ telemetry: "ui" }).uiTelemetry, true);
  assert.equal(effectiveUi({ preset: "guided" }).adaptiveTelemetry, true);
  assert.equal(effectiveUi({ preset: "guided", telemetry: "inherit" }).adaptiveTelemetry, true);
  assert.equal(effectiveSettingValue({ preset: "guided" }, "telemetry"), "adaptive");
  assert.equal(effectiveSettingValue({ preset: "guided", telemetry: "inherit" }, "telemetry"), "adaptive");
  assert.equal(presetBaseValue("guided", "telemetry"), "adaptive");
  for (const telemetry of ["manual", "auto", "ui", "meter"]) {
    assert.notEqual(effectiveUi({ preset: "guided", telemetry }).adaptiveTelemetry, true, telemetry);
    assert.equal(effectiveSettingValue({ preset: "guided", telemetry }, "telemetry"), telemetry);
  }
  assert.equal(effectiveUi({ preset: "guided", telemetry: "ui" }).uiTelemetry, true);
  assert.equal(effectiveUi({ preset: "guided", telemetry: "meter" }).meter, true);
});

test("reminder settings follow the preset matrix, explicit overrides, bounds and stock protection", () => {
  const offDefaults = {
    progressUpdates: "off",
    progressSilentTurns: 5,
    progressSilentSeconds: 60,
    progressMaxReminders: 3,
    contextReminders: "off",
    contextReminderInterval: 16,
    contextReminderRepeat: 0,
  };
  assert.deepEqual(resolveReminderSettings({}), offDefaults);
  assert.deepEqual(resolveReminderSettings({ preset: "inherit" }), offDefaults);
  for (const preset of ["freehand", "freehand-core", "freehand-omp", "balanced", "guided"])
    assert.equal(resolveReminderSettings({ preset }).progressUpdates, "on", preset);
  for (const preset of ["unchained", "raw", "autonomous", "headless", "lite", "worker", "native", "off", "stock"])
    assert.equal(resolveReminderSettings({ preset }).progressUpdates, "off", preset);
  for (const preset of ["freehand", "freehand-core", "freehand-omp", "raw", "headless", "balanced", "guided", "native"])
    assert.equal(resolveReminderSettings({ preset }).contextReminders, "adaptive", preset);
  for (const preset of ["autonomous", "lite"])
    assert.equal(resolveReminderSettings({ preset }).contextReminders, "periodic", preset);
  for (const preset of ["unchained", "worker", "off", "stock", "inherit"])
    assert.equal(resolveReminderSettings({ preset }).contextReminders, "off", preset);
  assert.equal(PRESETS.freehand.progressUpdates, "on");
  assert.equal(PRESETS.unchained.progressUpdates, "off");
  assert.equal(PRESETS.guided.contextReminders, "adaptive");
  assert.equal(PRESETS.balanced.contextReminders, "adaptive");
  assert.equal(PRESETS.freehand.contextReminders, "adaptive");
  assert.equal(PRESETS["freehand-omp"].contextReminders, "adaptive");
  assert.equal(PRESETS.headless.contextReminders, "adaptive");
  assert.equal(PRESETS.unchained.contextReminders, "off");
  assert.equal(PRESETS.lite.contextReminders, "periodic");
  assert.equal(PRESETS.autonomous.contextReminders, "periodic");
  assert.equal(presetBaseValue("worker", "contextReminders"), "off");
  assert.equal(presetBaseValue("guided", "progressUpdates"), "on");
  assert.equal(presetBaseValue("guided", "contextReminders"), "adaptive");
  assert.equal(presetBaseValue("unchained", "progressUpdates"), "off");
  assert.equal(presetBaseValue("stock", "contextReminders"), "off");
  assert.deepEqual(
    resolveReminderSettings({
      progressUpdates: "on",
      progressSilentTurns: 128,
      progressSilentSeconds: 1,
      progressMaxReminders: 1,
      contextReminders: "periodic",
      contextReminderInterval: 1,
    }),
    {
      progressUpdates: "on",
      progressSilentTurns: 128,
      progressSilentSeconds: 1,
      progressMaxReminders: 1,
      contextReminders: "periodic",
      contextReminderInterval: 1,
      contextReminderRepeat: 0,
    },
  );
  assert.equal(resolveReminderSettings({ preset: "guided", progressUpdates: "off" }).progressUpdates, "off");
  assert.equal(resolveReminderSettings({ preset: "guided", progressUpdates: "inherit" }).progressUpdates, "on");
  assert.equal(resolveReminderSettings({ preset: "guided", contextReminders: "inherit" }).contextReminders, "adaptive");
  assert.equal(
    resolveReminderSettings({ preset: "freehand", contextReminders: "periodic", contextReminderInterval: 9 })
      .contextReminders,
    "periodic",
  );
  assert.equal(resolveReminderSettings({ preset: "guided", progressSilentTurns: 0 }).progressSilentTurns, 5);
  assert.equal(
    resolveReminderSettings({ progressSilentSeconds: 601, progressMaxReminders: 2.5, contextReminderInterval: "16" })
      .progressSilentSeconds,
    60,
  );
  assert.equal(
    resolveReminderSettings({ progressSilentSeconds: 601, progressMaxReminders: 2.5, contextReminderInterval: "16" })
      .progressMaxReminders,
    3,
  );
  assert.deepEqual(
    resolveReminderSettings({ preset: "stock", progressUpdates: "on", contextReminders: "periodic" }),
    offDefaults,
  );
  assert.deepEqual(
    resolveReminderSettings({ preset: "off", progressUpdates: "on", contextReminders: "adaptive" }),
    offDefaults,
  );
  assert.equal(effectiveSettingValue({ preset: "stock", progressUpdates: "on" }, "progressUpdates"), "off");
  assert.equal(
    effectiveSettingValue({ preset: "guided", contextReminders: "inherit" }, "contextReminders"),
    "adaptive",
  );
  assert.deepEqual(inactiveSettings({ preset: "stock", progressUpdates: "on" }), [
    { key: "progressUpdates", needs: "Preset is not Full OMP or Off" },
  ]);
  assert.deepEqual(
    inactiveSettings({ progressUpdates: "off", progressSilentTurns: 9 }).map((x) => x.key),
    ["progressSilentTurns"],
  );
  assert.deepEqual(inactiveSettings({ progressUpdates: "on", progressSilentTurns: 9 }), []);
  assert.deepEqual(
    inactiveSettings({ contextReminders: "adaptive", contextReminderInterval: 9 }).map((x) => x.key),
    ["contextReminderInterval"],
  );
  assert.deepEqual(inactiveSettings({ contextReminders: "periodic", contextReminderInterval: 9 }), []);
  const repeats = {
    freehand: 12,
    "freehand-core": 12,
    "freehand-omp": 12,
    guided: 12,
    balanced: 16,
    headless: 16,
    raw: 24,
    native: 32,
    unchained: 0,
    autonomous: 0,
    lite: 0,
    worker: 0,
    stock: 0,
    off: 0,
  };
  for (const [preset, repeat] of Object.entries(repeats))
    assert.equal(resolveReminderSettings({ preset }).contextReminderRepeat, repeat, preset);
  assert.equal(resolveReminderSettings({ preset: "freehand", contextReminderRepeat: 0 }).contextReminderRepeat, 0);
  assert.equal(resolveReminderSettings({ preset: "native", contextReminderRepeat: 129 }).contextReminderRepeat, 32);
  assert.deepEqual(
    inactiveSettings({ contextReminders: "periodic", contextReminderRepeat: 9 }).map((x) => x.key),
    ["contextReminderRepeat"],
  );
});

test("built-in presets pin every varying axis of the resolved matrix", () => {
  const keys = [
    "promptMode",
    "toolProfile",
    "skillMode",
    "memoryMode",
    "cues",
    "reminders",
    "ttsr",
    "intentTracing",
    "bashOutput",
    "autoPrune",
    "telemetry",
    "meterStyle",
    "editTiming",
    "contextAccess",
    "transcriptScope",
    "compaction",
    "progressUpdates",
    "contextReminders",
    "contextReminderInterval",
  ];
  const matrix = [
    [
      "unchained",
      "descriptive",
      "bash",
      "off",
      "lean",
      "off",
      "off",
      "off",
      "off",
      "raw",
      "off",
      "meter",
      "freehand",
      "immediate",
      "file",
      "full",
      "freehand",
      "off",
      "off",
      16,
    ],
    [
      "freehand",
      "descriptive",
      "bash",
      "catalog",
      "lean",
      "on",
      "off",
      "off",
      "off",
      "raw",
      "native",
      "meter",
      "freehand",
      "immediate",
      "file",
      "safe",
      "freehand",
      "on",
      "adaptive",
      16,
    ],
    [
      "freehand-core",
      "descriptive",
      "hybrid",
      "compact",
      "lean",
      "on",
      "off",
      "off",
      "off",
      "raw",
      "native",
      "meter",
      "freehand",
      "immediate",
      "both",
      "safe",
      "freehand",
      "on",
      "adaptive",
      16,
    ],
    [
      "freehand-omp",
      "freehand",
      "native",
      "compact",
      "native",
      "on",
      "native",
      "native",
      "native",
      "native",
      "native",
      "meter",
      "freehand",
      "cache-aware",
      "both",
      "safe",
      "native",
      "on",
      "adaptive",
      16,
    ],
    [
      "raw",
      "raw",
      "native",
      "compact",
      "native",
      "off",
      "native",
      "native",
      "native",
      "native",
      "native",
      "auto",
      "percent",
      "immediate",
      "tool",
      "safe",
      "last-resort",
      "off",
      "adaptive",
      16,
    ],
    [
      "autonomous",
      "freehand",
      "native",
      "compact",
      "native",
      "on",
      "native",
      "native",
      "native",
      "native",
      "native",
      "adaptive",
      "percent",
      "cache-aware",
      "tool",
      "safe",
      "native",
      "off",
      "periodic",
      16,
    ],
    [
      "headless",
      "freehand",
      "native",
      "compact",
      "native",
      "off",
      "native",
      "native",
      "native",
      "native",
      "native",
      "manual",
      "percent",
      "cache-aware",
      "tool",
      "safe",
      "native",
      "off",
      "adaptive",
      16,
    ],
    [
      "lite",
      "minimal",
      "hybrid",
      "off",
      "lean",
      "off",
      "native",
      "native",
      "native",
      "native",
      "native",
      "manual",
      "percent",
      "immediate",
      "tool",
      "safe",
      "native",
      "off",
      "periodic",
      8,
    ],
    [
      "worker",
      "minimal",
      "native",
      "compact",
      "lean",
      "off",
      "native",
      "native",
      "native",
      "native",
      "native",
      "manual",
      "percent",
      "immediate",
      "tool",
      "safe",
      "native",
      "off",
      "off",
      16,
    ],
    [
      "balanced",
      "minimal",
      "native",
      "compact",
      "native",
      "on",
      "native",
      "native",
      "native",
      "native",
      "native",
      "auto",
      "percent",
      "cache-aware",
      "tool",
      "safe",
      "native",
      "on",
      "adaptive",
      16,
    ],
    [
      "guided",
      "normal",
      "native",
      "native",
      "native",
      "on",
      "native",
      "native",
      "native",
      "native",
      "native",
      "adaptive",
      "percent",
      "cache-aware",
      "tool",
      "safe",
      "native",
      "on",
      "adaptive",
      16,
    ],
    [
      "native",
      "normal",
      "native",
      "native",
      "native",
      "on",
      "native",
      "native",
      "native",
      "native",
      "native",
      "ui",
      "percent",
      "immediate",
      "tool",
      "safe",
      "native",
      "off",
      "adaptive",
      16,
    ],
    [
      "stock",
      "normal",
      "native",
      "native",
      "native",
      "on",
      "native",
      "native",
      "native",
      "native",
      "native",
      "manual",
      "percent",
      "immediate",
      "tool",
      "safe",
      "native",
      "off",
      "off",
      16,
    ],
    [
      "off",
      "normal",
      "off",
      "native",
      "native",
      "on",
      "native",
      "native",
      "native",
      "native",
      "native",
      "manual",
      "percent",
      "immediate",
      "tool",
      "safe",
      "native",
      "off",
      "off",
      16,
    ],
  ];
  for (const [preset, ...values] of matrix) {
    assert.equal(values.length, keys.length, preset);
    keys.forEach((key, index) =>
      assert.equal(effectiveSettingValue({ preset }, key), values[index], `${preset} ${key}`),
    );
  }
  const covered = (key) => [...new Set(matrix.map((row) => row[1 + keys.indexOf(key)]))].sort();
  assert.deepEqual(covered("telemetry"), ["adaptive", "auto", "manual", "meter", "ui"]);
  assert.deepEqual(covered("contextReminders"), ["adaptive", "off", "periodic"]);
  assert.deepEqual(covered("editTiming"), ["cache-aware", "immediate"]);
  assert.deepEqual(covered("compaction"), ["freehand", "last-resort", "native"]);
});

test("no two built-in presets resolve to identical effective settings", () => {
  const seen = new Map();
  for (const preset of [...PRESET_SPECTRUM, "off"]) {
    const fingerprint = Object.keys(SETTINGS_SCHEMA)
      .filter((key) => key !== "preset")
      .map((key) => `${key}=${effectiveSettingValue({ preset }, key)}`)
      .join("|");
    assert.ok(!seen.has(fingerprint), `${preset} resolves identically to ${seen.get(fingerprint)}`);
    seen.set(fingerprint, preset);
  }
});

test("reminder settings parse in custom presets and inherit through routed and exact targets", () => {
  const parsed = parseCustomPresets(
    "mine=guided+progressUpdates:off+contextReminders:periodic+contextReminderInterval:4+progressSilentTurns:2",
  );
  assert.equal(parsed.get("mine").base, "guided");
  assert.deepEqual(parsed.get("mine").overrides, {
    progressUpdates: "off",
    contextReminders: "periodic",
    contextReminderInterval: 4,
    progressSilentTurns: 2,
  });
  assert.ok("error" in parseCustomPresets("mine=stock+progressUpdates:on"));
  assert.ok("error" in parseCustomPresets("mine=guided+progressSilentSeconds:601"));
  assert.ok("error" in parseCustomPresets("mine=guided+contextReminders:sometimes"));
  assert.ok("error" in parseCustomPresets("mine=guided+progressSilentTurns:2.5"));
  const routed = resolvedPresetPreferences(
    { preset: "inherit", progressUpdates: "off", contextReminderInterval: 7 },
    { preset: "guided", source: "agent", rule: "main" },
  );
  assert.deepEqual(
    [
      resolveReminderSettings(routed).progressUpdates,
      resolveReminderSettings(routed).contextReminders,
      resolveReminderSettings(routed).contextReminderInterval,
    ],
    ["on", "adaptive", 7],
  );
  const routedCustom = resolvedPresetPreferences(
    { preset: "inherit", progressUpdates: "on", customPresets: "mine=guided+progressUpdates:off" },
    { preset: "mine", source: "agent", rule: "main" },
  );
  assert.equal(resolveReminderSettings(routedCustom).progressUpdates, "off");
  const targetConfigs = withTargetConfig(
    { progressUpdates: "on", contextReminders: "adaptive" },
    { kind: "model", id: "prov/model" },
    {
      base: "balanced",
      overrides: { progressUpdates: "off", contextReminders: "periodic", contextReminderInterval: 3 },
    },
  );
  const exact = resolvedPresetPreferences(
    { progressUpdates: "on", contextReminders: "adaptive", targetConfigs },
    { preset: "balanced", source: "model-config", rule: "prov/model" },
  );
  assert.deepEqual(
    [
      resolveReminderSettings(exact).progressUpdates,
      resolveReminderSettings(exact).contextReminders,
      resolveReminderSettings(exact).contextReminderInterval,
    ],
    ["off", "periodic", 3],
  );
  const stockTarget = withTargetConfig({ progressUpdates: "on" }, { kind: "role", id: "task" }, "stock");
  const stockPrefs = resolvedPresetPreferences(
    { progressUpdates: "on", targetConfigs: stockTarget },
    { preset: "stock", source: "role-config", rule: "task" },
  );
  assert.equal(resolveReminderSettings(stockPrefs).progressUpdates, "off");
});

test("preset spectrum is the contract order and removed preset names no longer resolve", () => {
  assert.deepEqual(
    [...PRESET_SPECTRUM],
    [
      "unchained",
      "freehand",
      "freehand-core",
      "freehand-omp",
      "raw",
      "autonomous",
      "headless",
      "lite",
      "worker",
      "balanced",
      "guided",
      "native",
      "stock",
    ],
  );
  assert.equal(PRESETS["freehand-omp"].editTiming, "cache-aware");
  assert.equal(resolvePreferences({ preset: "freehand-omp" }).editTiming, "cache-aware");
  for (const removed of ["hybrid", "economy"]) {
    // `preset` is no longer a saved setting: the validator drops it silently.
    const legacy = validateNativePreferences({ preset: removed });
    assert.deepEqual(legacy.ignored, [], `${removed}: the preset key is not a saved setting`);
    assert.equal("preset" in legacy.preferences, false, removed);
    assert.ok("error" in parseCustomPresets(`mine=${removed}`), removed);
    assert.ok("error" in parseAgentScope(`main,task=${removed}`), removed);
    assert.ok("error" in parseModelRules(`*opus*=${removed}`), removed);
    assert.equal(resolvePreferences({ preset: removed }).profile, "context", removed);
    assert.deepEqual(sessionPreset(parseAgentScope("main"), [], { kind: "main" }, null), {
      preset: "stock",
      source: "default",
    });
  }
  assert.equal("preset" in SETTINGS_SCHEMA, false, "the global preset setting is removed");
});

test("settings form renders documented fields and omits the removed model-binding UI", () => {
  const html = nativeSettingsForm(defaults());
  assert.deepEqual(selectValues(html, "promptMode"), SETTINGS_SCHEMA.promptMode.values);
  assert.doesNotMatch(html, /<select[^>]*name="preset"/, "the removed global preset select is gone");
  assert.equal("preset" in SETTINGS_SCHEMA, false);
  assert.deepEqual(selectValues(html, "skillMode"), SETTINGS_SCHEMA.skillMode.values);
  assert.deepEqual(selectValues(html, "cues"), ["inherit", "on", "off"]);
  assert.deepEqual(selectValues(html, "contextAccess"), ["inherit", "tool", "file", "both"]);
  assert.deepEqual(selectValues(html, "transcriptScope"), ["inherit", "safe", "full"]);
  assert.deepEqual(selectValues(html, "reminders"), ["inherit", "native", "off"]);
  assert.deepEqual(selectValues(html, "progressUpdates"), ["inherit", "on", "off"]);
  assert.deepEqual(selectValues(html, "contextReminders"), ["inherit", "off", "adaptive", "periodic"]);
  const silentTurns = numberInput(html, "progressSilentTurns");
  assert.deepEqual(
    [silentTurns.type, silentTurns.min, silentTurns.max, silentTurns.value],
    ["number", "1", "128", "5"],
  );
  const silentSeconds = numberInput(html, "progressSilentSeconds");
  assert.deepEqual(
    [silentSeconds.type, silentSeconds.min, silentSeconds.max, silentSeconds.value],
    ["number", "1", "600", "60"],
  );
  const maxReminders = numberInput(html, "progressMaxReminders");
  assert.deepEqual(
    [maxReminders.type, maxReminders.min, maxReminders.max, maxReminders.value],
    ["number", "1", "10", "3"],
  );
  const reminderInterval = numberInput(html, "contextReminderInterval");
  assert.deepEqual(
    [reminderInterval.type, reminderInterval.min, reminderInterval.max, reminderInterval.value],
    ["number", "1", "128", "16"],
  );
  assert.deepEqual(selectValues(html, "compaction"), ["inherit", "native", "last-resort", "freehand"]);
  assert.deepEqual(selectValues(html, "ttsr"), ["inherit", "native", "off"]);
  assert.deepEqual(selectValues(html, "intentTracing"), ["inherit", "native", "off"]);
  assert.deepEqual(selectValues(html, "bashOutput"), ["inherit", "native", "raw"]);
  assert.deepEqual(selectValues(html, "autoPrune"), ["inherit", "native", "off"]);
  assert.deepEqual(selectValues(html, "meterStyle"), ["inherit", "freehand", "percent"]);
  assert.deepEqual(selectValues(html, "editTiming"), ["inherit", "immediate", "cache-aware", "cold-only"]);
  assert.deepEqual(selectValues(html, "mediaEdits"), ["inherit", "drop", "off"]);
  assert.deepEqual(selectValues(html, "mcpMode"), ["inherit", "native", "lazy", "strict"]);
  assert(selectValues(html, "telemetry").includes("meter"));
  const reserve = numberInput(html, "compactionReserve");
  assert.equal(reserve.type, "number");
  assert.equal(reserve.min, "50");
  assert.equal(reserve.max, "99");
  assert.equal(reserve.value, "95");
  assert.match(html, /name="promptProjectContext"/);
  assert.equal(SETTINGS_SCHEMA.agents.type, "string");
  assert.match(html, /<input type="text"[^>]*name="agents"[^>]*value="main"[^>]*>/);
  assert.equal(SETTINGS_SCHEMA.customPresets.type, "string");
  assert.match(
    html,
    /<input type="text"[^>]*name="customPresets"[^>]*value=""[^>]*placeholder="name=freehand\+compaction:native;other=freehand-core\+meterStyle:percent"/,
  );
  assert.match(html, /Submit to review changes before saving/);
  assert.match(html, /Inherit follows your preset\./);
  assert.doesNotMatch(html, /Current model:|Saved exact-model bindings|name="modelBinding"/);
  assert.doesNotMatch(html, /name="myConfig"|my-config/);
});

test("settings form validates merged custom preset references and preserves empty optional definitions", async () => {
  const existing = { customPresets: "quiet=freehand+compaction:native", agents: "main=quiet", models: "*opus*=quiet" };
  const notifications = [];
  const removeDefinition = await editNativeSettings(
    {
      ui: {
        formDialog: async () => ({ data: { customPresets: "other=freehand-core" } }),
        notify: (message, level) => notifications.push({ message, level }),
      },
    },
    existing,
  );
  assert.deepEqual(removeDefinition, []);
  assert.match(notifications.at(-1).message, /agents:.*quiet/);
  assert.match(notifications.at(-1).message, /models:.*quiet/);
  assert.match(notifications.at(-1).message, /Invalid Freehand plugin settings submission/);

  const renamed = await editNativeSettings(
    {
      ui: {
        formDialog: async () => ({
          data: { customPresets: "other=freehand-core", agents: "main=other", models: "*opus*=other" },
        }),
      },
    },
    existing,
  );
  assert.deepEqual(renamed, [
    { key: "customPresets", value: "other=freehand-core" },
    { key: "agents", value: "main=other" },
    { key: "models", value: "*opus*=other" },
  ]);

  const cleared = await editNativeSettings(
    {
      ui: {
        formDialog: async () => ({ data: { customPresets: "none" } }),
      },
    },
    { customPresets: "quiet=freehand", agents: "main", models: "" },
  );
  assert.deepEqual(cleared, [{ key: "customPresets", value: "" }]);
});
test("control center routes Settings to the workspace", async () => {
  const calls = [],
    menus = [];
  const ctx = {
    hasUI: true,
    ui: {
      select: async (title, options) => {
        menus.push(options);
        return "Settings workspace — targets, presets, advanced";
      },
    },
  };
  await controlCenter(ctx, (command) => calls.push(command), { profile: "context", promptMode: "normal" });
  assert.deepEqual(calls, ["settings"]);
  assert(menus[0].length > 0);
});

test("nativeOmpCommand verifies the omp binary and node/bun entry-point launchers, nothing else", () => {
  // A native omp (or omp.exe) executable runs the CLI directly.
  assert.deepEqual(nativeOmpCommand("/usr/local/bin/omp"), { executable: "/usr/local/bin/omp", leadArgs: [] });
  assert.deepEqual(nativeOmpCommand("C:\\Users\\x\\AppData\\Roaming\\npm\\omp.exe"), {
    executable: "C:\\Users\\x\\AppData\\Roaming\\npm\\omp.exe",
    leadArgs: [],
  });
  assert.deepEqual(nativeOmpCommand("/opt/OMP"), { executable: "/opt/OMP", leadArgs: [] });
  // node/bun running omp's entry point: the entry path leads the arguments.
  assert.deepEqual(nativeOmpCommand("/usr/local/bin/node", "/usr/local/lib/node_modules/@oh-my-pi/pi/omp.js"), {
    executable: "/usr/local/bin/node",
    leadArgs: ["/usr/local/lib/node_modules/@oh-my-pi/pi/omp.js"],
  });
  assert.deepEqual(
    nativeOmpCommand(
      "C:\\Program Files\\bun\\bun.exe",
      "C:\\Users\\x\\.bun\\install\\global\\node_modules\\omp\\omp.mjs",
    ),
    {
      executable: "C:\\Program Files\\bun\\bun.exe",
      leadArgs: ["C:\\Users\\x\\.bun\\install\\global\\node_modules\\omp\\omp.mjs"],
    },
  );
  assert.deepEqual(nativeOmpCommand("/home/x/.bun/bin/bun", "/home/x/.bun/install/global/packages/omp/dist/omp"), {
    executable: "/home/x/.bun/bin/bun",
    leadArgs: ["/home/x/.bun/install/global/packages/omp/dist/omp"],
  });
  assert.deepEqual(nativeOmpCommand("node.exe", "omp.ts"), { executable: "node.exe", leadArgs: ["omp.ts"] });
  assert.deepEqual(nativeOmpCommand("/usr/bin/bun", "/x/omp.cjs"), {
    executable: "/usr/bin/bun",
    leadArgs: ["/x/omp.cjs"],
  });
  // Anything else is refused: other programs, other entry points, no entry point.
  assert.equal(nativeOmpCommand("/usr/bin/node", "/usr/local/bin/some-other-tool.js"), null);
  assert.equal(nativeOmpCommand("/usr/bin/node", ""), null);
  assert.equal(nativeOmpCommand("/usr/bin/deno", "/x/omp.js"), null);
  assert.equal(nativeOmpCommand("/usr/bin/bunx", "/x/omp.js"), null);
  assert.equal(nativeOmpCommand("/usr/bin/python3", "/x/omp"), null);
  assert.equal(nativeOmpCommand("/usr/bin/node", "/x/omp.jsx"), null);
  assert.equal(nativeOmpCommand("/usr/bin/node", "/x/my-omp.js"), null);
});
