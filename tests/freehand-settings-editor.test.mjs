import assert from "node:assert/strict";
import test from "node:test";
import freehand from "../src/core.ts";
import plugin from "../src/index.ts";
import { writeNativeSetting } from "../src/settings.ts";
import { host, j } from "./helpers/freehand-host.mjs";

test("settings editor accepts confirmation, writes one exact value, and reloads before status", async (t) => {
  const h = await host(t, { ui: true, form: false, native: true, config: { preset: "native" } });
  assert.equal(h.settingsReads, 1);
  assert.match(await h.run("status"), /prompt=normal/);
  h.queue.push(
    (options) => options.find((option) => option.startsWith("All settings")),
    (options) => options.find((option) => option.startsWith("Preset · ")),
    (options) => options.find((option) => option.startsWith("balanced — ")),
  );
  h.confirmQueue.push(true);
  const message = await h.run("settings advanced");
  assert.equal(h.dialogs[0].title, "Freehand · Edit saved features");
  assert.equal(h.dialogs[1].title, "Freehand · All settings");
  assert(h.dialogs[1].options.includes("Preset · Native"));
  assert.match(h.dialogs[2].title, /^Freehand · Preset — The global Preset is built-in only/);
  assert(h.dialogs[2].options.some((option) => option.startsWith("stock —")));
  assert(h.dialogs[2].options.some((option) => option.startsWith("balanced —")));
  assert.equal(h.dialogs[3].title, "Save Freehand plugin setting");
  assert.deepEqual(h.writes, [{ name: "omp-freehand", cwd: h.dir, key: "preset", value: "balanced" }]);
  assert.equal(h.config.preset, "balanced");
  assert.equal(h.settingsReads, 3);
  assert.match(message, /Saved preset = balanced/);
  assert.match(message, /Saved\/native preferences applied/);
  assert.match(await h.run("status"), /prompt=minimal/);
  const snapshot = j(await h.run("settings status"));
  assert.equal(snapshot.settings.preferences.preset, "balanced");
  assert.equal(snapshot.live.prompt, "minimal");
});

test("settings editor decline writes nothing and keeps live and cached settings", async (t) => {
  const h = await host(t, { ui: true, form: false, native: true, config: { preset: "native" } });
  h.queue.push(
    (options) => options.find((option) => option.startsWith("All settings")),
    (options) => options.find((option) => option.startsWith("Prompt style · ")),
    (options) => options.find((option) => option.startsWith("raw — ")),
  );
  h.confirmQueue.push(false);
  await h.run("settings advanced");
  assert.equal(h.writes.length, 0);
  assert.deepEqual(h.config, { preset: "native" });
  assert.equal(h.settingsReads, 2);
  assert.equal(h.dialogs[3].title, "Save Freehand plugin setting");
  assert.match(await h.run("status"), /prompt=normal/);
  assert.equal(j(await h.run("settings status")).live.prompt, "normal");
});

test("settings writer failure warns and never applies or reloads", async (t) => {
  const attempts = [];
  const h = await host(t, {
    ui: true,
    form: false,
    native: true,
    config: { preset: "native" },
    writeSetting: async (name, cwd, key, value) => {
      attempts.push({ name, cwd, key, value });
      throw new Error("disk full");
    },
  });
  h.queue.push(
    (options) => options.find((option) => option.startsWith("All settings")),
    (options) => options.find((option) => option.startsWith("Preset · ")),
    (options) => options.find((option) => option.startsWith("balanced — ")),
  );
  h.confirmQueue.push(true);
  const message = await h.run("settings advanced");
  assert.deepEqual(attempts, [{ name: "omp-freehand", cwd: h.dir, key: "preset", value: "balanced" }]);
  assert.equal(h.writes.length, 0);
  assert.equal(h.config.preset, "native");
  assert.equal(h.settingsReads, 2);
  assert.match(message, /could not save preset/i);
  assert.match(message, /disk full/);
  assert.match(await h.run("status"), /prompt=normal/);
  assert.equal(j(await h.run("settings status")).settings.preferences.preset, "native");
});

test("guided setup previews a goal and trials it only after confirmation, with saved settings untouched", async (t) => {
  const config = { preset: "freehand", promptMode: "freehand", toolProfile: "hybrid" };
  const h = await host(t, { native: true, ui: true, config });
  const explanation = await h.run("explain");
  assert.match(explanation, /global/i);
  assert.match(explanation, /hybrid/i);
  assert.match(explanation, /prompt/i);
  const pickShell = (options) => options.find((option) => /freehand/i.test(option) && /shell|bash/i.test(option));
  h.queue.push(pickShell);
  h.confirmQueue.push(false);
  await h.run("guide");
  assert.match(await h.run("status"), /presetSource=global; prompt=freehand/);
  h.queue.push((options) => options.find((option) => option.startsWith("Try a preset for this session")), pickShell);
  h.confirmQueue.push(true);
  await h.run("settings");
  assert.match(await h.run("status"), /presetSource=session; prompt=descriptive/);
  assert.deepEqual(h.selection, ["bash", "task"]);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.config, config);
  await h.run("preset auto");
  assert.match(await h.run("status"), /presetSource=global; prompt=freehand/);
});

test("headless explanation reports stock without opening UI or changing tools", async (t) => {
  const h = await host(t, { native: true, config: { preset: "stock" } });
  const original = h.selection.slice();
  assert.match(await h.run("explain"), /stock/i);
  await h.run("guide");
  assert.equal(h.dialogs.length, 0);
  assert.deepEqual(h.selection, original);
  assert.deepEqual(h.writes, []);
});

test("headless settings falls back to read-only diagnostics", async (t) => {
  const h = await host(t, { native: true, config: { promptMode: "raw", telemetryInterval: 3 } });
  const snapshot = j(await h.run("settings"));
  assert.equal(snapshot.settings.preferences.promptMode, "raw");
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
    native: true,
    config: { telemetryInterval: 8, pressureThreshold: 60 },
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
    native: true,
    config: { telemetryInterval: 8, pressureThreshold: 60 },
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
  assert.deepEqual(h.config, { telemetryInterval: 8, pressureThreshold: 60 });
  const live = j(await h.run("settings status")).live;
  assert.equal(live.interval, 8);
  assert.equal(live.pressureThreshold, 60);
});

test("writeNativeSetting rejects invalid enum and unknown key before the injected writer", async () => {
  let calls = 0;
  const writer = async () => {
    calls++;
  };
  await assert.rejects(async () => writeNativeSetting(process.cwd(), "preset", "bogus", writer));
  await assert.rejects(async () => writeNativeSetting(process.cwd(), "unknownSetting", 1, writer));
  await assert.rejects(async () => writeNativeSetting(process.cwd(), "telemetryInterval", 2.5, writer));
  assert.equal(calls, 0);
  let args;
  await writeNativeSetting(process.cwd(), "preset", "balanced", async (...values) => {
    args = values;
  });
  assert.deepEqual(args, ["omp-freehand", process.cwd(), "preset", "balanced"]);
});

test("settings apply warns when reread value is masked by a project override", async (t) => {
  const writes = [];
  const h = await host(t, {
    ui: true,
    form: false,
    native: true,
    config: { preset: "native" },
    writeSetting: async (name, cwd, key, value) => {
      writes.push({ name, cwd, key, value });
    },
  });
  h.queue.push(
    (options) => options.find((option) => option.startsWith("All settings")),
    (options) => options.find((option) => option.startsWith("Preset · ")),
    (options) => options.find((option) => option.startsWith("balanced — ")),
  );
  h.confirmQueue.push(true);
  const message = await h.run("settings advanced");
  assert.deepEqual(writes, [{ name: "omp-freehand", cwd: h.dir, key: "preset", value: "balanced" }]);
  assert.match(message, /Saved preset = balanced/);
  assert.match(message, /Effective preset is still native; check project overrides/);
  assert.equal(h.settingsReads, 3);
  assert.match(await h.run("status"), /prompt=normal/);
});

test("the editor never offers toolProfile=off, but keeps an already saved off visible", async (t) => {
  const h = await host(t, { ui: true, native: true, config: {} });
  h.formQueue.push(() => undefined);
  h.queue.push((options) => options.find((option) => option.startsWith("Tools & prompt")));
  await h.run("settings advanced");
  assert.doesNotMatch(h.forms[0].html, /<option value="off"[^>]*>Off — Older saved value/);
  const saved = await host(t, { ui: true, native: true, config: { toolProfile: "off" } });
  saved.formQueue.push(() => undefined);
  saved.queue.push((options) => options.find((option) => option.startsWith("Tools & prompt")));
  await saved.run("settings advanced");
  assert.match(saved.forms[0].html, /<option value="off" selected>/);
});
