import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SETTINGS_SCHEMA,
  DEFAULT_UI,
  PRESETS,
  PRESET_SPECTRUM,
  validateNativePreferences,
  effectiveUi,
  mergePreferences,
  resolveModeSettings,
  resolveReminderSettings,
  effectiveSettingValue,
  presetBaseValue,
  inactiveSettings,
  parseCustomPresets,
  parseAgentScope,
  parseModelRules,
  sessionPreset,
  exactConfigTarget,
  resolvedPresetPreferences,
  withTargetConfig,
  nativeOmpCommand,
} from "../src/settings.ts";
import { validateProfile, readProfile, saveProfile } from "../src/common.ts";
import { nativeSettingsForm, editNativeSettings, controlCenter } from "../src/ui.ts";
const legacy = {
  version: 1,
  profile: "context",
  memoryMode: "native",
  promptMode: "minimal",
  skillMode: "catalog",
  autoTelemetry: false,
  effortGrant: null,
};
const extended = {
  ...legacy,
  onlyModel: "test/model",
  promptMode: "descriptive",
  skillMode: "off",
  cues: "off",
  meter: true,
  meterStyle: "freehand",
  editTiming: "cache-aware",
  contextAccess: "file",
  transcriptScope: "safe",
  compactionMode: "freehand",
  compactionReserve: 80,
  promptProjectContext: false,
  reminders: "off",
  ttsr: "off",
  intentTracing: "off",
  bashOutput: "raw",
  autoPrune: "off",
};
const temp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "fh41-test-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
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
});
test("presets freehand and freehand-core map to the documented runtime shape", () => {
  assert.equal(PRESETS.freehand.profile, "bash");
  assert.equal(PRESETS.freehand.promptMode, "descriptive");
  assert.equal(PRESETS.freehand.skillMode, "catalog");
  assert.equal(PRESETS.freehand.compactionMode, "freehand");
  assert.equal(PRESETS.freehand.ttsr, "off");
  assert.equal(PRESETS.freehand.intentTracing, "off");
  assert.equal(PRESETS.freehand.bashOutput, "raw");
  assert.equal(resolveModeSettings({ preset: "freehand" }).autoPrune, "native");
  assert.equal(PRESETS.freehand.meterStyle, "freehand");
  assert.equal(resolveModeSettings({ preset: "freehand" }).editTiming, "immediate");
  assert.equal(PRESETS.freehand.cues, "off");
  assert.equal(PRESETS.freehand.contextAccess, "file");
  assert.equal(resolveModeSettings({ preset: "freehand" }).transcriptScope, "safe");
  assert.equal(PRESETS.unchained.skillMode, "off");
  assert.equal(PRESETS.unchained.transcriptScope, "full");
  assert.equal(PRESETS.unchained.autoPrune, "off");
  assert.equal(SETTINGS_SCHEMA.myConfig, undefined);
  assert.equal(PRESETS["my-config"], undefined);
  assert.equal(PRESETS["freehand-core"].profile, "hybrid");
  assert.equal(PRESETS["freehand-core"].contextAccess, "both");
  const freehand = mergePreferences(legacy, false, { preset: "freehand" });
  assert.equal(freehand.compactionMode, "freehand");
  assert.equal(freehand.ttsr, "off");
  assert.equal(freehand.intentTracing, "off");
  assert.equal(freehand.bashOutput, "raw");
  assert.equal(resolveModeSettings({ preset: "freehand" }).autoPrune, "native");
  assert.equal(freehand.meterStyle, "freehand");
  assert.equal(resolveModeSettings({ preset: "freehand" }).editTiming, "immediate");
  assert.equal(freehand.promptMode, "descriptive");
  assert.equal(resolveModeSettings({ preset: "freehand" }).meter, true);
  assert.equal(freehand.cues, "off");
  assert.equal(freehand.contextAccess, "file");
  assert.equal(resolveModeSettings({ preset: "freehand" }).transcriptScope, "safe");
  assert.equal(freehand.effortGrant, null);
  const core = mergePreferences(legacy, false, { preset: "freehand-core" });
  assert.equal(core.profile, "hybrid");
  assert.equal(core.contextAccess, "both");
  assert.equal(resolveModeSettings({ preset: "freehand-core" }).compactionReserve, 95);
  assert.deepEqual(mergePreferences(legacy, false, {}), legacy);
});

test("freehand-omp, headless, lite and worker resolve to their stated settings and work as custom bases", () => {
  const resolved = (preset) => mergePreferences(legacy, false, { preset });
  const freehandOmp = resolved("freehand-omp");
  assert.equal(freehandOmp.profile, "context");
  assert.equal(freehandOmp.promptMode, "descriptive");
  assert.equal(freehandOmp.skillMode, "catalog");
  assert.equal(freehandOmp.memoryMode, "native");
  assert.equal(freehandOmp.telemetry, "meter");
  assert.equal(freehandOmp.cues, "off");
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
  });
  const headless = resolved("headless");
  assert.equal(headless.profile, "context");
  assert.equal(headless.promptMode, "freehand");
  assert.equal(headless.skillMode, "catalog");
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
  assert.equal(worker.skillMode, "catalog");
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
test("resolveModeSettings has documented defaults, explicit values and inherited base", () => {
  assert.deepEqual(resolveModeSettings({}), {
    cues: "on",
    meter: false,
    meterStyle: "percent",
    editTiming: "immediate",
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
  const base = {
    cues: "off",
    meter: true,
    meterStyle: "percent",
    editTiming: "immediate",
    contextAccess: "both",
    transcriptScope: "full",
    compactionMode: "last-resort",
    compactionReserve: 70,
    promptProjectContext: false,
    reminders: "off",
    ttsr: "native",
    intentTracing: "native",
    bashOutput: "native",
    autoPrune: "native",
  };
  assert.deepEqual(
    resolveModeSettings(
      {
        cues: "inherit",
        telemetry: "inherit",
        contextAccess: "inherit",
        transcriptScope: "inherit",
        compaction: "inherit",
        promptProjectContext: undefined,
      },
      base,
    ),
    base,
  );
  assert.deepEqual(resolveModeSettings({ contextAccess: "tool" }, base).contextAccess, "tool");
  assert.equal(resolveModeSettings({}, PRESETS.freehand).compactionMode, "freehand");
  assert.equal(resolveModeSettings({}, PRESETS.freehand).meter, true);
  assert.equal(resolveModeSettings({}, PRESETS.freehand).reminders, "off");
  assert.equal(resolveModeSettings({}, PRESETS.freehand).cues, "off");
  assert.equal(resolveModeSettings({}, PRESETS.freehand).compactionMode, "freehand");
  assert.equal(resolveModeSettings({ preset: "freehand" }).cues, "off");
  assert.equal(resolveModeSettings({ preset: "freehand" }).contextAccess, "file");
  assert.equal(resolveModeSettings({ preset: "freehand" }).meter, true);
  assert.equal(resolveModeSettings({ preset: "freehand-core" }).contextAccess, "both");
  assert.equal(resolveModeSettings({ preset: "freehand" }, { contextAccess: "both" }).contextAccess, "file");
  assert.equal(resolveModeSettings({}, PRESETS["freehand-core"]).reminders, "off");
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
      "off",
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
      "catalog",
      "lean",
      "off",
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
      "descriptive",
      "native",
      "catalog",
      "native",
      "off",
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
      "catalog",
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
      "catalog",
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
      "catalog",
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
      "catalog",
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
      "catalog",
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
      "full",
      "native",
      "on",
      "native",
      "native",
      "native",
      "native",
      "native",
      "adaptive",
      "percent",
      "immediate",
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
      "full",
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
      "full",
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
      "full",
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

test("saved preset names migrate when read: hybrid to freehand-core with native memory, economy to freehand-omp", () => {
  // (d) The spectrum is the contract order.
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
  // (c) Freehand over all OMP tools waits out a warm cache.
  assert.equal(PRESETS["freehand-omp"].editTiming, "cache-aware");
  assert.equal(mergePreferences(legacy, false, { preset: "freehand-omp" }).editTiming, "cache-aware");
  // (a) Global preset: sibling memoryMode carries the migrated override.
  const globalMigrated = validateNativePreferences({ preset: "hybrid" });
  assert.deepEqual(globalMigrated.preferences, { preset: "freehand-core", memoryMode: "native" });
  assert.equal(mergePreferences(legacy, false, globalMigrated.preferences).memoryMode, "native");
  assert.equal(mergePreferences(legacy, false, { preset: "hybrid" }).memoryMode, "native");
  // (a) Model config: the stored definition migrates base and override.
  const modelPrefs = { targetConfigs: JSON.stringify({ model: { "prov/model": "hybrid" } }) };
  const modelTarget = exactConfigTarget(modelPrefs, "prov/model", []);
  assert.deepEqual(modelTarget, { preset: "freehand-core", source: "model-config", rule: "prov/model" });
  const modelResolved = resolvedPresetPreferences(modelPrefs, modelTarget);
  assert.equal(modelResolved.preset, "freehand-core");
  assert.equal(modelResolved.memoryMode, "native");
  // (a) Custom preset base.
  assert.deepEqual(parseCustomPresets("mine=hybrid").get("mine"), {
    base: "freehand-core",
    overrides: { memoryMode: "native" },
  });
  const customRouted = resolvedPresetPreferences(
    { customPresets: "mine=hybrid", memoryMode: "lean" },
    { preset: "mine", source: "agent", rule: "main" },
  );
  assert.equal(customRouted.preset, "freehand-core");
  assert.equal(mergePreferences(legacy, false, customRouted).memoryMode, "native");
  // (a) Routing tokens and a session choice read back under the old name.
  const agentTarget = sessionPreset(
    parseAgentScope("main,task=hybrid"),
    [],
    { kind: "sub", name: "task" },
    null,
    "raw",
  );
  const agentResolved = resolvedPresetPreferences({ memoryMode: "lean" }, agentTarget);
  assert.equal(agentResolved.preset, "freehand-core");
  assert.equal(mergePreferences(legacy, false, agentResolved).memoryMode, "native");
  const ruleTarget = sessionPreset(
    parseAgentScope("main"),
    parseModelRules("*opus*=hybrid"),
    { kind: "main" },
    "prov/opus-1",
    undefined,
  );
  assert.equal(
    mergePreferences(legacy, false, resolvedPresetPreferences({ memoryMode: "lean" }, ruleTarget)).memoryMode,
    "native",
  );
  const sessionResolved = resolvedPresetPreferences({ memoryMode: "lean" }, { preset: "hybrid", source: "session" });
  assert.equal(sessionResolved.preset, "freehand-core");
  assert.equal(mergePreferences(legacy, false, sessionResolved).memoryMode, "native");
  // (b) Economy is the renamed freehand-omp definition, cache-aware edits included.
  assert.deepEqual(validateNativePreferences({ preset: "economy" }).preferences, { preset: "freehand-omp" });
  assert.equal(parseCustomPresets("mine=economy").get("mine").base, "freehand-omp");
  const economyResolved = mergePreferences(legacy, false, { preset: "economy" });
  assert.equal(economyResolved.editTiming, "cache-aware");
  assert.equal(economyResolved.profile, "context");
});

test("old saved profiles still validate and new mode fields round-trip", (t) => {
  assert.deepEqual(validateProfile(legacy), legacy);
  const d = temp(t),
    file = path.join(d, "profile.json");
  saveProfile(legacy, file);
  assert.deepEqual(readProfile(file), legacy);
  saveProfile(extended, file);
  assert.deepEqual(readProfile(file), extended);
  const withRows = {
    ...extended,
    modelProfiles: [{ ...legacy, onlyModel: "test/other", cues: "on", contextAccess: "both" }],
  };
  saveProfile(withRows, file);
  assert.deepEqual(readProfile(file), withRows);
  assert.throws(
    () => validateProfile({ ...legacy, skillMode: "off", promptMode: "descriptive", compactionReserve: 49 }),
    /compaction reserve/,
  );
  assert.throws(() => validateProfile({ ...legacy, cues: "maybe" }), /cue mode/);
  assert.throws(() => validateProfile({ ...legacy, contextAccess: "all" }), /context access/);
});

test("settings form renders documented fields and omits the removed model-binding UI", () => {
  const html = nativeSettingsForm(defaults());
  assert.deepEqual(selectValues(html, "promptMode"), SETTINGS_SCHEMA.promptMode.values);
  assert(selectValues(html, "preset").includes("unchained"));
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
  assert.deepEqual(selectValues(html, "editTiming"), ["inherit", "immediate", "cache-aware"]);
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
  assert.match(html, /Inherit follows your preset or saved profile/);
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
test("control center has no legacy exact-model entry and routes Settings to the workspace", async () => {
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
  assert(!menus[0].some((label) => /legacy|exact-model/i.test(label)));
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
