import assert from "node:assert/strict";
import test from "node:test";
import freehand from "../src/core.ts";
import plugin from "../src/index.ts";
import { writeNativeSetting } from "../src/settings.ts";
import { formControls, formChoice, host, j } from "./helpers/freehand-host.mjs";

test("settings editor accepts confirmation, writes one exact value, and reloads before status", async (t) => {
  const h = await host(t, { ui: true, form: false, config: { agents: "main=native" } });
  assert.equal(h.settingsReads, 1);
  assert.match(await h.run("status"), /editTiming=immediate/);
  h.queue.push(
    (options) => options.find((option) => option.startsWith("All settings")),
    (options) => options.find((option) => option.startsWith("Edit timing · ")),
    (options) => options.find((option) => option.startsWith("cache-aware — ")),
  );
  h.confirmQueue.push(true);
  const message = await h.run("settings advanced");
  assert.equal(h.dialogs[0].title, "Freehand · Edit saved features");
  assert.equal(h.dialogs[1].title, "Freehand · All settings");
  assert(!h.dialogs[1].options.some((option) => option.startsWith("Preset · ")), "no global preset to edit");
  assert(h.dialogs[1].options.some((option) => option.startsWith("Agents · ")));
  assert.match(h.dialogs[2].title, /^Freehand · Edit timing — /);
  assert(h.dialogs[2].options.some((option) => option.startsWith("immediate —")));
  assert.equal(h.dialogs[3].title, "Save Freehand plugin setting");
  assert.equal(h.dialogs.filter((dialog) => dialog.title.startsWith("Save Freehand plugin setting")).length, 1);
  assert.deepEqual(h.writes, [{ name: "omp-freehand", cwd: h.dir, key: "editTiming", value: "cache-aware" }]);
  assert.equal(h.config.editTiming, "cache-aware");
  assert.equal(h.settingsReads, 4);
  assert.match(message, /Saved editTiming = cache-aware/);
  assert.match(message, /Saved\/native preferences applied/);
  assert.match(await h.run("status"), /editTiming=cache-aware/);
  const snapshot = j(await h.run("settings status"));
  assert.equal(snapshot.settings.preferences.editTiming, "cache-aware");
  assert.equal(snapshot.live.prompt, "normal");
});

test("settings editor decline writes nothing and keeps live and cached settings", async (t) => {
  const h = await host(t, { ui: true, form: false, config: { agents: "main=native" } });
  h.queue.push(
    (options) => options.find((option) => option.startsWith("All settings")),
    (options) => options.find((option) => option.startsWith("Prompt style · ")),
    (options) => options.find((option) => option.startsWith("raw — ")),
  );
  h.confirmQueue.push(false);
  await h.run("settings advanced");
  assert.equal(h.writes.length, 0);
  assert.deepEqual(h.config, { agents: "main=native" });
  assert.equal(h.settingsReads, 2);
  assert.equal(h.dialogs[3].title, "Save Freehand plugin setting");
  assert.equal(h.dialogs.filter((dialog) => dialog.title.startsWith("Save Freehand plugin setting")).length, 1);
  assert.match(await h.run("status"), /prompt=normal/);
  assert.equal(j(await h.run("settings status")).live.prompt, "normal");
});

test("settings writer failure warns and never applies or reloads", async (t) => {
  const attempts = [];
  const h = await host(t, {
    ui: true,
    form: false,
    config: { agents: "main=native" },
    writeSetting: async (name, cwd, key, value) => {
      attempts.push({ name, cwd, key, value });
      throw new Error("disk full");
    },
  });
  h.queue.push(
    (options) => options.find((option) => option.startsWith("All settings")),
    (options) => options.find((option) => option.startsWith("Edit timing · ")),
    (options) => options.find((option) => option.startsWith("cache-aware — ")),
  );
  h.confirmQueue.push(true);
  const message = await h.run("settings advanced");
  assert.deepEqual(attempts, [{ name: "omp-freehand", cwd: h.dir, key: "editTiming", value: "cache-aware" }]);
  assert.equal(h.writes.length, 0);
  assert.equal(h.config.agents, "main=native");
  assert.equal(h.settingsReads, 3);
  assert.equal(h.dialogs.filter((dialog) => dialog.title.startsWith("Save Freehand plugin setting")).length, 1);
  assert.match(message, /could not save editTiming/i);
  assert.match(message, /disk full/);
  assert.match(await h.run("status"), /prompt=normal/);
  assert.equal(j(await h.run("settings status")).settings.preferences.agents, "main=native");
});

test("guided setup previews a goal and trials it only after confirmation, with saved settings untouched", async (t) => {
  const config = { agents: "main=freehand", promptMode: "freehand", toolProfile: "hybrid" };
  const h = await host(t, { ui: true, config });
  const explanation = await h.run("explain");
  assert.match(explanation, /agent rule "main=freehand"/i);
  assert.match(explanation, /hybrid/i);
  assert.match(explanation, /prompt/i);
  const pickShell = (options) => options.find((option) => /freehand/i.test(option) && /shell|bash/i.test(option));
  h.queue.push(pickShell);
  h.confirmQueue.push(false);
  await h.run("guide");
  assert.match(await h.run("status"), /presetSource=agent \(main\); prompt=descriptive/);
  h.queue.push((options) => options.find((option) => option.startsWith("Try a preset for this session")), pickShell);
  h.confirmQueue.push(true);
  await h.run("settings");
  assert.match(await h.run("status"), /presetSource=session; prompt=descriptive/);
  assert.deepEqual(h.selection, ["bash", "task"]);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.config, config);
  await h.run("preset auto");
  assert.match(await h.run("status"), /presetSource=agent \(main\); prompt=descriptive/);
});

test("headless explanation reports stock without opening UI or changing tools", async (t) => {
  const h = await host(t, { config: { agents: "main=stock" } });
  const original = h.selection.slice();
  assert.match(await h.run("explain"), /stock/i);
  await h.run("guide");
  assert.equal(h.dialogs.length, 0);
  assert.deepEqual(h.selection, original);
  assert.deepEqual(h.writes, []);
});

test("headless settings falls back to read-only diagnostics", async (t) => {
  const h = await host(t, {
    config: { customPresets: "hd=native+promptMode:raw", agents: "main=hd", telemetryInterval: 3 },
  });
  const snapshot = j(await h.run("settings"));
  assert.equal(snapshot.settings.preferences.agents, "main=hd");
  assert.equal(snapshot.settings.preferences.telemetryInterval, 3);
  assert.equal(snapshot.live.prompt, "raw");
  assert.equal(snapshot.live.interval, 3);
  assert.match(snapshot.note, /\/freehand opens the settings workspace.*\/freehand explain shows the active settings/);
  assert.equal(h.dialogs.length, 0);
  assert.equal(h.writes.length, 0);
  assert.equal(h.settingsReads, 1);
});

test("numeric settings accept integer boundaries through native input", async (t) => {
  const h = await host(t, {
    ui: true,
    form: false,
    config: { agents: "main=native", telemetryInterval: 8, pressureThreshold: 60 },
  });
  const picks = [
    ["telemetryInterval", "1"],
    ["telemetryInterval", "128"],
    ["pressureThreshold", "0"],
    ["pressureThreshold", "95"],
  ];
  for (const [field, value] of picks) {
    h.queue.push(
      (options) => options.find((option) => option.startsWith("All settings")),
      (options) =>
        options.find((option) =>
          option.startsWith(
            { telemetryInterval: "Pulse interval", pressureThreshold: "Pressure threshold" }[field] + " · ",
          ),
        ),
      value,
    );
    h.confirmQueue.push(true);
    await h.run("settings advanced");
  }
  assert.deepEqual(
    h.writes.map((write) => [write.key, write.value]),
    picks.map(([key, value]) => [key, Number(value)]),
  );
  assert.equal(h.config.telemetryInterval, 128);
  assert.equal(h.config.pressureThreshold, 95);
  const live = j(await h.run("settings status")).live;
  assert.equal(live.interval, 128);
  assert.equal(live.pressureThreshold, 95);
});

test("numeric settings reject non-integer and out-of-range input without writing", async (t) => {
  const h = await host(t, {
    ui: true,
    form: false,
    config: { agents: "main=native", telemetryInterval: 8, pressureThreshold: 60 },
  });
  const rejected = [
    ["telemetryInterval", "0"],
    ["telemetryInterval", "129"],
    ["telemetryInterval", "2.5"],
    ["pressureThreshold", "-1"],
    ["pressureThreshold", "96"],
    ["pressureThreshold", "2.5"],
    ["telemetryInterval", "abc"],
  ];
  for (const [field, value] of rejected) {
    h.queue.push(
      (options) => options.find((option) => option.startsWith("All settings")),
      (options) =>
        options.find((option) =>
          option.startsWith(
            { telemetryInterval: "Pulse interval", pressureThreshold: "Pressure threshold" }[field] + " · ",
          ),
        ),
      value,
    );
    await h.run("settings advanced");
  }
  assert.equal(h.writes.length, 0);
  assert.deepEqual(h.config, { agents: "main=native", telemetryInterval: 8, pressureThreshold: 60 });
  const live = j(await h.run("settings status")).live;
  assert.equal(live.interval, 8);
  assert.equal(live.pressureThreshold, 60);
});

test("writeNativeSetting rejects invalid enum and unknown key before the injected writer", async () => {
  let calls = 0;
  const writer = async () => {
    calls++;
  };
  await assert.rejects(async () => writeNativeSetting(process.cwd(), "preset", "balanced", writer));
  await assert.rejects(async () => writeNativeSetting(process.cwd(), "unknownSetting", 1, writer));
  await assert.rejects(async () => writeNativeSetting(process.cwd(), "telemetryInterval", 2.5, writer));
  assert.equal(calls, 0);
  let args;
  await writeNativeSetting(process.cwd(), "telemetry", "ui", async (...values) => {
    args = values;
  });
  assert.deepEqual(args, ["omp-freehand", process.cwd(), "telemetry", "ui"]);
});

test("settings apply reports a value OMP did not keep instead of claiming it saved", async (t) => {
  const writes = [];
  const h = await host(t, {
    ui: true,
    form: false,
    config: { agents: "main=native" },
    writeSetting: async (name, cwd, key, value) => {
      writes.push({ name, cwd, key, value });
    },
  });
  h.queue.push(
    (options) => options.find((option) => option.startsWith("All settings")),
    (options) => options.find((option) => option.startsWith("Edit timing · ")),
    (options) => options.find((option) => option.startsWith("cache-aware — ")),
  );
  h.confirmQueue.push(true);
  const message = await h.run("settings advanced");
  assert.deepEqual(writes, [{ name: "omp-freehand", cwd: h.dir, key: "editTiming", value: "cache-aware" }]);
  assert.doesNotMatch(message, /Saved editTiming/);
  assert.match(message, /Not kept: editTiming\. OMP read back different values right after writing them/);
  assert.equal(h.settingsReads, 4);
  assert.match(await h.run("status"), /editTiming=immediate/);
});

test("tool access offers the global off switch and shows its saved value", async (t) => {
  const h = await host(t, { ui: true, config: {} });
  h.formQueue.push(() => undefined);
  h.queue.push((options) => options.find((option) => option.startsWith("Tools & prompt")));
  await h.run("settings advanced");
  assert(formChoice(formControls(h.forms[0].html).get("toolProfile")).options.includes("off"));
  const saved = await host(t, { ui: true, config: { toolProfile: "off" } });
  saved.formQueue.push(() => undefined);
  saved.queue.push((options) => options.find((option) => option.startsWith("Tools & prompt")));
  await saved.run("settings advanced");
  assert.equal(formChoice(formControls(saved.forms[0].html).get("toolProfile")).selected, "off");
});

test("advanced editor refuses to overwrite a touched field changed externally while it was open", async (t) => {
  const h = await host(t, { ui: true, form: false, config: { agents: "main=native" } });
  h.queue.push(
    (options) => options.find((option) => option.startsWith("All settings")),
    (options) => {
      h.setConfig({ agents: "main=stock" });
      return options.find((option) => option.startsWith("Agents · "));
    },
    "main=balanced",
  );
  h.confirmQueue.push(true);
  const message = await h.run("settings advanced");
  assert.deepEqual(
    h.dialogs[2].title,
    "Freehand · Agents — Which agents Freehand runs in, comma-separated: main (your session), all (every subagent except advisor unless explicitly named), or subagent names such as task, scout, reviewer. Agents not listed run stock OMP. Add =preset to give an agent its own built-in or customPresets name, e.g. main=freehand,task=freehand-core,scout=stock; a subagent without its own preset uses all=…. An entry without a preset (such as the default main) selects none: that agent runs stock OMP unless an exact model or role config or a Models rule assigns one. /freehand agents overrides this until OMP restarts.",
  );
  assert.equal(h.writes.length, 0);
  assert.equal(h.config.agents, "main=stock");
  assert.equal(h.settingsReads, 3);
  assert.match(message, /changed externally \(agents\)/);
  assert.equal(h.dialogs.filter((dialog) => dialog.title.startsWith("Save Freehand plugin setting")).length, 1);
});

test("advanced editor keeps an external change to an untouched field while saving a touched one", async (t) => {
  const h = await host(t, {
    ui: true,
    form: false,
    config: { agents: "main=native", telemetryInterval: 8 },
  });
  h.queue.push(
    (options) => options.find((option) => option.startsWith("All settings")),
    (options) => {
      h.setConfig({ agents: "main=native", telemetryInterval: 3 });
      return options.find((option) => option.startsWith("Agents · "));
    },
    "main=balanced",
  );
  h.confirmQueue.push(true);
  const message = await h.run("settings advanced");
  assert.deepEqual(
    h.writes.map((write) => [write.key, write.value]),
    [["agents", "main=balanced"]],
  );
  assert.equal(h.config.agents, "main=balanced");
  assert.equal(h.config.telemetryInterval, 3);
  assert.match(message, /Saved agents = main=balanced/);
  assert.equal(j(await h.run("settings status")).live.interval, 3);
});

test("advanced editor can explicitly replace a customPresets document that was already ignored", async (t) => {
  const h = await host(t, { ui: true, config: { agents: "main=native", customPresets: "not valid ===" } });
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  h.formQueue.push({ data: { customPresets: "mine=balanced" } });
  h.confirmQueue.push(true);
  const message = await h.run("settings advanced");
  assert.deepEqual(h.writes, [{ name: "omp-freehand", cwd: h.dir, key: "customPresets", value: "mine=balanced" }]);
  assert.equal(h.config.customPresets, "mine=balanced");
  assert.match(message, /Saved customPresets = mine=balanced/);
});

test("advanced editor cannot replace an ignored document whose invalid text changed while it was open", async (t) => {
  const h = await host(t, { ui: true, config: { agents: "main=native", customPresets: "not valid ===" } });
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  h.formQueue.push(() => {
    h.setConfig({ agents: "main=native", customPresets: "changed differently ===" });
    return { data: { customPresets: "mine=balanced" } };
  });
  h.confirmQueue.push(true);
  const message = await h.run("settings advanced");
  assert.equal(h.writes.length, 0);
  assert.equal(h.config.customPresets, "changed differently ===");
  assert.match(message, /Cannot save while these saved documents are invalid\/ignored: customPresets/);
});

test("advanced editor saves an unrelated field without replacing an already ignored document", async (t) => {
  const h = await host(t, {
    ui: true,
    config: { agents: "main=native", customPresets: "not valid ===", telemetryInterval: 8 },
  });
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  h.formQueue.push({ data: { telemetryInterval: 3 } });
  h.confirmQueue.push(true);
  const message = await h.run("settings advanced");
  assert.deepEqual(
    h.writes.map((write) => [write.key, write.value]),
    [["telemetryInterval", 3]],
  );
  assert.equal(h.config.telemetryInterval, 3);
  assert.equal(h.config.customPresets, "not valid ===");
  assert.match(message, /Saved telemetryInterval = 3/);
});

test("advanced editor is blocked when a routing document newly becomes ignored while it is open", async (t) => {
  const h = await host(t, {
    ui: true,
    form: false,
    config: { agents: "main=native", customPresets: "mine=balanced" },
  });
  h.queue.push(
    (options) => options.find((option) => option.startsWith("All settings")),
    (options) => {
      h.setConfig({ agents: "main=native", customPresets: "broken ===" });
      return options.find((option) => option.startsWith("Custom presets · "));
    },
    "mine2=balanced",
  );
  h.confirmQueue.push(true);
  const message = await h.run("settings advanced");
  assert.equal(h.writes.length, 0);
  assert.equal(h.config.customPresets, "broken ===");
  assert.equal(h.settingsReads, 3);
  assert.match(message, /Cannot save while these saved documents are invalid\/ignored: customPresets/);
});

test("advanced editor cannot remove a custom preset pinned by this session", async (t) => {
  const h = await host(t, {
    ui: true,
    config: { agents: "main=freehand", customPresets: "temp_preset=balanced" },
  });
  await h.run("preset temp_preset");
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  h.formQueue.push({ data: { customPresets: "none" } });
  h.confirmQueue.push(true);
  const message = await h.run("settings advanced");
  assert.equal(h.writes.length, 0);
  assert.equal(h.config.customPresets, "temp_preset=balanced");
  assert.match(message, /pinned by 1 active session/);
});

test("advanced editor cannot remove a custom preset still referenced by a live override", async (t) => {
  const h = await host(t, {
    ui: true,
    config: { preset: "freehand", customPresets: "live_ref=balanced", agents: "main" },
  });
  await h.run("agents main=live_ref");
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  h.formQueue.push({ data: { customPresets: "none" } });
  h.confirmQueue.push(true);
  const message = await h.run("settings advanced");
  assert.equal(h.writes.length, 0);
  assert.equal(h.config.customPresets, "live_ref=balanced");
  assert.match(message, /live process override/);
});

test("advanced form stops at a later writer failure and reloads only the saved keys", async (t) => {
  const attempts = [];
  const h = await host(t, {
    ui: true,
    config: { telemetryInterval: 8 },
    writeSetting: async (name, cwd, key, value) => {
      attempts.push({ name, cwd, key, value });
      if (key === "telemetry") throw new Error("disk full");
      h.setConfig({ ...h.config, [key]: value });
    },
  });
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  h.formQueue.push({ data: { agents: "main=balanced", telemetry: "ui", telemetryInterval: 3 } });
  h.confirmQueue.push(true);
  const message = await h.run("settings advanced");
  assert.deepEqual(
    attempts.map(({ key, value }) => [key, value]),
    [
      ["agents", "main=balanced"],
      ["telemetry", "ui"],
    ],
  );
  assert.equal(h.config.agents, "main=balanced");
  assert.equal(h.config.telemetry, undefined);
  assert.equal(h.config.telemetryInterval, 8);
  assert.equal(h.settingsReads, 4);
  assert.match(
    message,
    /^Saved agents = main=balanced\. Freehand could not save telemetry: (?:Error: )?disk full\. No remaining settings were attempted\./,
  );
  assert.match(await h.run("status"), /prompt=minimal/);
});

test("advanced form with unchanged values confirms nothing and writes nothing", async (t) => {
  const h = await host(t, { ui: true, config: { telemetryInterval: 8 } });
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  h.formQueue.push({ data: { agents: "main", telemetryInterval: 8 } });
  await h.run("settings advanced");
  assert.equal(h.writes.length, 0);
  assert.deepEqual(h.config, { telemetryInterval: 8 });
  assert.equal(h.dialogs.filter((dialog) => dialog.title.startsWith("Save Freehand plugin setting")).length, 0);
  assert.equal(h.settingsReads, 2);
});

test("a custom UI that declines falls back to the native settings dialog", async (t) => {
  const h = await host(t, {
    ui: true,
    form: false,
    config: { agents: "main=native" },
    custom: async () => undefined,
  });
  assert.equal(typeof h.ctx.ui.custom, "function");
  h.queue.push(
    (options) => options.find((option) => option.startsWith("All settings")),
    (options) => options.find((option) => option.startsWith("Edit timing · ")),
    (options) => options.find((option) => option.startsWith("cache-aware — ")),
  );
  h.confirmQueue.push(true);
  const message = await h.run("settings advanced");
  assert.ok(h.dialogs.some((dialog) => dialog.title === "Freehand · Edit saved features"));
  assert.deepEqual(
    h.writes.map((write) => [write.key, write.value]),
    [["editTiming", "cache-aware"]],
  );
  assert.equal(h.config.editTiming, "cache-aware");
  assert.match(message, /Saved editTiming = cache-aware/);
  assert.match(await h.run("status"), /editTiming=cache-aware/);
});
