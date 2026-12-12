import assert from "node:assert/strict";
import test from "node:test";
import freehand from "../src/core.ts";
import { validateNativePreferences, parseCustomPresets } from "../src/settings.ts";
import { readProfile } from "../src/common.ts";
import {
  text,
  model,
  host,
  j,
  pickStart,
  EDITOR_KEYS,
  customEditor,
  editorOpened,
  definitionOf,
} from "./helpers/freehand-host.mjs";

test("native control center selection and cancel", async (t) => {
  const h = await host(t, { ui: true });
  const notices = h.notifications.length;
  await h.run("");
  assert.equal(h.notifications.length, notices);
  h.queue.push("Change session preset", (o) => o.find((x) => x.startsWith("raw — ")));
  h.confirmQueue.push(false);
  await h.run("");
  assert.match(await h.run("status"), /prompt=normal/);
  h.queue.push("Change session preset", (o) => o.find((x) => x.startsWith("raw — ")));
  h.confirmQueue.push(true);
  await h.run("");
  assert.match(await h.run("status"), /prompt=raw/);
});

test("effort dialog explicit consent", async (t) => {
  const h = await host(t, { ui: true });
  h.queue.push("Effort grant", "max");
  h.confirmQueue.push(false);
  await h.run("configure");
  assert.equal(j(await h.execute({ action: "effort" })).enabled, false);
  h.queue.push("Effort grant", "max");
  h.confirmQueue.push(true);
  await h.run("configure");
  assert.equal(j(await h.execute({ action: "effort" })).enabled, true);
});

test("session configure shows what each value does", async (t) => {
  const h = await host(t, { ui: true });
  h.queue.push("Prompt style", (o) => o.find((x) => x.startsWith("raw — ")));
  await h.run("configure");
  const pick = h.dialogs.at(-1);
  assert.match(pick.title, /^Prompt style — How Freehand changes OMP's system prompt/);
  assert(pick.options.includes("minimal — One tactics paragraph replaced"));
  assert(pick.options.includes("descriptive — Short runtime description replaces the prompt"));
  assert.match(await h.run("status"), /prompt=raw/);
  h.queue.push("Context editing", (o) => o.find((x) => x.startsWith("pause — ")));
  await h.run("configure");
  assert(h.dialogs.at(-1).options.includes("resume — Apply saved edits"));
  assert.match(await h.run("status"), /overlay=paused/);
});

test("session commands change every mode field and profile save model persists them", async (t) => {
  const h = await host(t, {});
  for (const c of [
    "prompt descriptive",
    "prompt context off",
    "skills off",
    "cues off",
    "reminders off",
    "ttsr off",
    "intentTracing off",
    "bashOutput raw",
    "autoPrune off",
    "meterStyle freehand",
    "editTiming cache-aware",
    "access both",
    "transcript full",
    "telemetry meter",
    "compaction last-resort",
    "compaction reserve 90",
  ])
    await h.run(c);
  await h.run("profile save model");
  const saved = readProfile(h.profilePath);
  assert.equal(saved.onlyModel, "test/model");
  assert.equal(saved.promptMode, "descriptive");
  assert.equal(saved.promptProjectContext, false);
  assert.equal(saved.skillMode, "off");
  assert.equal(saved.cues, "off");
  assert.equal(saved.reminders, "off");
  assert.equal(saved.ttsr, "off");
  assert.equal(saved.intentTracing, "off");
  assert.equal(saved.bashOutput, "raw");
  assert.equal(saved.autoPrune, "off");
  assert.equal(saved.meterStyle, "freehand");
  assert.equal(saved.editTiming, "cache-aware");
  assert.equal(saved.contextAccess, "both");
  assert.equal(saved.transcriptScope, "full");
  assert.equal(saved.meter, true);
  assert.equal(saved.compactionMode, "last-resort");
  assert.equal(saved.compactionReserve, 90);
  assert.match(
    await h.run("status"),
    /ttsr=off; tracing=off; bashOutput=raw; autoPrune=off; meterStyle=freehand; editTiming=cache-aware/,
  );
  await h.run("access file");
  assert(!h.selection.includes("freehand_context"));
  await h.run("access tool");
  assert(h.selection.includes("freehand_context"));
});

test("preset manager rename retargets every rule that names the preset, in a valid order", async (t) => {
  const h = await host(t, {
    ui: true,
    native: true,
    config: {
      customPresets: "fh=freehand+compaction:native;x=freehand-core+memoryMode:native",
      agents: "main=fh,task",
      models: "*opus*=fh,*gpt*=x",
    },
  });
  h.queue.push(pickStart("fh · yours"), "Rename", "shell");
  h.confirmQueue.push(true);
  await h.run("presets");
  assert.deepEqual(
    h.writes.map(({ key, value }) => [key, value]),
    [
      [
        "customPresets",
        "fh=freehand+compaction:native;shell=freehand+compaction:native;x=freehand-core+memoryMode:native",
      ],
      ["agents", "main=shell,task"],
      ["models", "*opus*=shell,*gpt*=x"],
      ["customPresets", "shell=freehand+compaction:native;x=freehand-core+memoryMode:native"],
    ],
  );
  for (let i = 1; i <= h.writes.length; i++) {
    const state = Object.fromEntries(h.writes.slice(0, i).map(({ key, value }) => [key, value]));
    assert.equal(
      validateNativePreferences({
        customPresets: "fh=freehand+compaction:native;x=freehand-core+memoryMode:native",
        agents: "main=fh,task",
        models: "*opus*=fh,*gpt*=x",
        ...state,
      }).ignored.length,
      0,
      `step ${i} leaves valid settings`,
    );
  }
});

test("preset manager refuses to delete a preset that rules still use, and deletes an unused one", async (t) => {
  const h = await host(t, {
    ui: true,
    native: true,
    config: {
      customPresets: "fh=freehand+compaction:native;spare=freehand-core+memoryMode:native",
      models: "*opus*=fh",
    },
  });
  h.queue.push(pickStart("fh · yours"), "Delete");
  await h.run("presets");
  assert.equal(h.writes.length, 0);
  assert.ok(
    h.notifications.some(({ x, type }) => type === "warning" && /still used by Models rule \*opus\*=fh/.test(x)),
  );
  h.queue.push(pickStart("spare · yours"), "Delete");
  h.confirmQueue.push(true);
  await h.run("presets");
  assert.deepEqual(
    h.writes.map(({ key, value }) => [key, value]),
    [["customPresets", "fh=freehand+compaction:native"]],
  );
});

test("routing input keeps omitted text and clears only the rule explicitly set to none", async (t) => {
  const config = {
    preset: "native",
    agents: "main=raw,task=guided",
    models: "*model*=worker",
    customPresets: "worker=guided",
  };
  const h = await host(t, { ui: true, native: true, config });
  h.queue.push(pickStart("Presets & routing"));
  h.formQueue.push({ data: { agents: "", models: "none" } });
  h.confirmQueue.push(true);
  await h.run("settings advanced");
  assert.deepEqual(
    h.writes.map(({ key, value }) => [key, value]),
    [["models", ""]],
  );
  assert.equal(h.config.agents, config.agents);
  assert.equal(h.config.customPresets, config.customPresets);
  const status = await h.run("status");
  assert.match(status, /preset=raw;/);
  assert.match(status, /presetSource=agent/);
});

test("settings RPC fallback exposes unified Presets, Models, and Roles routes", async (t) => {
  const h = await host(t, {
    ui: true,
    native: true,
    config: { preset: "native", customPresets: "spare=guided" },
    host: {
      routingInventory: async () => ({ models: ["test/model"], roles: ["smol"], roleModels: { smol: "test/model" } }),
    },
  });
  h.confirmQueue.push(true);
  h.queue.push("Presets — built-in and saved combinations", pickStart("spare · yours"), "Use for this session");
  await h.run("settings");
  assert(h.dialogs[0].options.includes("Presets — built-in and saved combinations"));
  const presetActions = h.dialogs.find((dialog) => dialog.title.startsWith("Freehand · Preset spare"));
  assert.deepEqual(presetActions.options, ["Use for this session", "Rename", "Delete"]);
  assert.equal(h.writes.length, 0);
  assert.match(await h.run("status"), /preset=spare;/);
  h.queue.push(
    "Targets — configure a Model or Role",
    "Models — exact config for one model",
    (options) => options.find((option) => option.startsWith("test/model")),
    undefined,
  );
  await h.run("settings");
  const scopePicker = h.dialogs.find((dialog) => dialog.title === "Freehand · Configure");
  assert.deepEqual(scopePicker?.options, ["Roles — config for a model role", "Models — exact config for one model"]);
  assert(h.dialogs.some((dialog) => dialog.options.includes("Models — exact config for one model")));
  const modelPicker = h.dialogs.find((dialog) => dialog.title === "Freehand · Select model");
  assert(modelPicker?.options.some((option) => option.startsWith("test/model")));
  h.queue.push(
    "Targets — configure a Model or Role",
    "Roles — config for a model role",
    (options) => options.find((option) => option.startsWith("smol")),
    undefined,
  );
  await h.run("settings");
  assert(h.dialogs.some((dialog) => dialog.options.includes("Roles — config for a model role")));
  const rolePicker = h.dialogs.find((dialog) => dialog.title === "Freehand · Select role");
  assert(rolePicker?.options.some((option) => option.startsWith("smol")));
});

test("preset rename rejects reserved, duplicate, and malformed names without saving", async (t) => {
  const h = await host(t, {
    ui: true,
    native: true,
    config: { preset: "native", customPresets: "fh=freehand;spare=guided" },
  });
  h.queue.push(pickStart("spare · yours"), "Rename", "freehand", "fh", "Bad Name!");
  await h.run("presets");
  assert.equal(h.writes.length, 0);
  const warnings = h.notifications.filter(({ type }) => type === "warning").map(({ x }) => x);
  assert.equal(warnings.length, 3);
  assert.match(warnings[0], /built-in name/);
  assert.match(warnings[1], /already exists/);
  assert.match(warnings[2], /name/);
});

test("4-tab workspace loads a preset into Config, guards Esc, then saves only the selected model", async (t) => {
  const editor = customEditor();
  const targetConfigs = JSON.stringify({ model: { "test/other": "balanced" }, role: {} });
  const config = { preset: "native", customPresets: "portable=guided+compaction:last-resort", targetConfigs };
  const h = await host(t, { ui: true, native: true, config, custom: editor.custom });
  const run = h.run("");
  await editorOpened(editor, run);
  assert.ok(editor.frame().some((line) => line.includes("[1 Targets]")));
  editor.press("m", EDITOR_KEYS.enter);
  assert.ok(editor.frame().some((line) => line.includes("Selected: Model test/model")));
  assert.ok(editor.frame().some((line) => line.includes("Active session:")));
  assert.ok(editor.frame().some((line) => line.includes("[2 Presets]")));
  editor.press("3");
  assert.ok(editor.frame().some((line) => line.includes("[3 Config]")));
  editor.press("2");
  assert.ok(editor.frame().some((line) => line.includes("[2 Presets]")));
  editor.press(EDITOR_KEYS.down, EDITOR_KEYS.enter);
  assert.ok(editor.frame().some((line) => line.includes("[3 Config]")));
  assert.ok(editor.frame().some((line) => line.includes("portable")));
  assert.ok(editor.frame().some((line) => line.includes("[3 Config]")));
  assert.ok(editor.frame().some((line) => line.includes("loaded portable")));
  editor.press(EDITOR_KEYS.esc);
  assert.ok(editor.frame().some((line) => line.includes("UNSAVED CHANGES")));
  editor.press(EDITOR_KEYS.esc);
  assert.ok(editor.frame().some((line) => line.includes("Based on guided")));
  editor.press("s");
  assert.ok(editor.frame().some((line) => line.includes("REVIEW")));
  editor.press(EDITOR_KEYS.enter);
  await run;
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].key, "targetConfigs");
  const saved = JSON.parse(h.config.targetConfigs);
  assert.equal(saved.model["test/other"], "balanced");
  assert.deepEqual(definitionOf(saved.model["test/model"]), {
    base: "guided",
    overrides: { compaction: "last-resort" },
  });
  assert.deepEqual(saved.role, {});
  assert.equal(h.config.customPresets, config.customPresets);
});

test("workspace C saves a preset snapshot without assigning the target", async (t) => {
  const editor = customEditor();
  const h = await host(t, {
    ui: true,
    native: true,
    config: { preset: "native", customPresets: "spare=guided" },
    custom: editor.custom,
  });
  h.queue.push("portable-model");
  h.confirmQueue.push(true);
  const run = h.run("settings");
  await editorOpened(editor, run);
  editor.press("m", EDITOR_KEYS.enter, "3");
  assert.ok(editor.frame().some((line) => line.includes("Selected: Model test/model")));
  assert.ok(editor.frame().some((line) => line.includes("C Save as preset")));
  editor.press("c");
  await run;
  assert.deepEqual(
    h.writes.map(({ key }) => key),
    ["customPresets"],
  );
  const library = parseCustomPresets(h.config.customPresets);
  assert.equal(library.get("portable-model").base, "native");
  assert.equal(library.get("spare").base, "guided");
  assert.equal(h.config.targetConfigs, undefined);
});

test("workspace freehand-command forwards to the user command handler", async (t) => {
  const h = await host(t, { ui: true, native: true, config: { preset: "native" } });
  h.ctx.ui.custom = async () => ({ kind: "freehand-command", command: "meter details" });
  await h.run("settings");
  const details = j(h.notifications.at(-1).x);
  assert.equal(details.estimate.tokens, 1234);
  assert.equal(details.latestRequest.status, "recorded");
});
