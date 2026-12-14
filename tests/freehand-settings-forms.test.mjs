import assert from "node:assert/strict";
import test from "node:test";
import freehand from "../src/core.ts";
import plugin from "../src/index.ts";
import { DETAIL, host, assertNativeForm, j } from "./helpers/freehand-host.mjs";

test("native settings form lists every schema field, current values, and no global preset", async (t) => {
  const config = {
    agents: "main=native",
    telemetry: "ui",
    telemetryInterval: 3,
    statusIndicator: false,
    discovery: "discoverable",
  };
  const h = await host(t, { ui: true, config });
  h.formQueue.push(() => undefined);
  h.queue.push(
    (options) => options.find((option) => option.startsWith("Advanced —")),
    (options) => options.find((option) => option.startsWith("All settings")),
  );
  await h.run("settings");
  assert.equal(h.forms.length, 1);
  assertNativeForm(h.forms[0].html, config);
  assert.equal(h.writes.length, 0);
  assert.equal(h.confirmQueue.length, 0);
  assert.equal(h.settingsReads, 2);
  assert.equal(h.dialogs.length, 2);
});

test("native settings form saves one changed field after one exact confirmation", async (t) => {
  const h = await host(t, { ui: true, config: {} });
  h.formQueue.push({ data: { agents: "main=balanced" } });
  h.confirmQueue.push(true);
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  const message = await h.run("settings advanced");
  assert.equal(h.forms.length, 1);
  assert.deepEqual(h.writes, [{ name: "omp-freehand", cwd: h.dir, key: "agents", value: "main=balanced" }]);
  assert.equal(h.config.agents, "main=balanced");
  assert.equal(h.settingsReads, 4);
  const confirms = h.dialogs.filter((dialog) => dialog.title.startsWith("Save Freehand plugin setting"));
  assert.equal(confirms.length, 1);
  assert.equal(confirms[0].title, "Save Freehand plugin setting");
  assert.equal(
    confirms[0].message,
    `Save to your OMP user preferences for omp-freehand?\n\nAgents: main → main=balanced\n${DETAIL("agents", "main=balanced")}\n\nReloading replaces session-only Freehand changes; discovery changes require restart.`,
  );
  assert.match(message, /Saved agents = main=balanced/);
  assert.match(await h.run("status"), /prompt=minimal/);
});

test("native settings form cancellation and unchanged submissions write nothing", async (t) => {
  const h = await host(t, { ui: true, config: { telemetryInterval: 8 } });
  h.formQueue.push(undefined);
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  await h.run("settings advanced");
  h.formQueue.push({ data: { agents: "main=balanced" }, timedOut: true });
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  await h.run("settings advanced");
  h.formQueue.push({ data: { agents: "main", telemetryInterval: 8 } });
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  await h.run("settings advanced");
  assert.equal(h.forms.length, 3);
  assert.equal(h.writes.length, 0);
  assert.equal(h.dialogs.length, 3);
  assert.equal(h.confirmQueue.length, 0);
  assert.equal(h.settingsReads, 4);
  assert.deepEqual(h.config, { telemetryInterval: 8 });
  assert.match(await h.run("status"), /stock OMP for this session/);
});

test("a section form treats blank number inputs as unchanged and saves the edited field", async (t) => {
  const h = await host(t, { ui: true, config: { telemetryInterval: 12 } });
  h.formQueue.push({ data: { telemetry: "ui", telemetryInterval: "", pressureThreshold: "  " } });
  h.confirmQueue.push(true);
  h.queue.push((options) => options.find((option) => option.startsWith("Telemetry & display")));
  await h.run("settings advanced");
  assert.deepEqual(
    h.writes.map(({ key, value }) => [key, value]),
    [["telemetry", "ui"]],
  );
  assert.equal(h.config.telemetryInterval, 12);
  assert.doesNotMatch(h.forms[0].html, /name="preset"/);
  assert.match(h.forms[0].html, /name="telemetryInterval"/);
});

test("native settings form rejects every change when one companion field is invalid", async (t) => {
  const h = await host(t, { ui: true, config: { telemetryInterval: 8 } });
  h.formQueue.push({ data: { agents: "main=balanced", telemetryInterval: 129 } });
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  const message = await h.run("settings advanced");
  h.formQueue.push({ data: { agents: "main=bogus", telemetryInterval: 3 } });
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  await h.run("settings advanced");
  assert.equal(h.forms.length, 2);
  assert.equal(h.writes.length, 0);
  assert.equal(h.dialogs.length, 2);
  assert.equal(h.settingsReads, 3);
  assert.deepEqual(h.config, { telemetryInterval: 8 });
  assert.match(await h.run("status"), /stock OMP for this session/);
});

test("native settings form saves multiple valid values in schema order and reloads", async (t) => {
  const h = await host(t, { ui: true, config: { telemetryInterval: 8 } });
  h.formQueue.push({ data: { telemetryInterval: 3, telemetry: "ui", agents: "main=balanced" } });
  h.confirmQueue.push(true);
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  const message = await h.run("settings advanced");
  assert.deepEqual(
    h.writes.map(({ key, value }) => [key, value]),
    [
      ["agents", "main=balanced"],
      ["telemetry", "ui"],
      ["telemetryInterval", 3],
    ],
  );
  assert.equal(h.config.agents, "main=balanced");
  assert.equal(h.config.telemetry, "ui");
  assert.equal(h.config.telemetryInterval, 3);
  assert.equal(h.settingsReads, 4);
  const confirms = h.dialogs.filter((dialog) => dialog.title.startsWith("Save Freehand plugin setting"));
  assert.equal(confirms.length, 1);
  assert.equal(confirms[0].title, "Save Freehand plugin settings");
  assert.equal(
    confirms[0].message,
    `Save to your OMP user preferences for omp-freehand?\n\nAgents: main → main=balanced\n${DETAIL("agents", "main=balanced")}\nTelemetry: Inherit → UI only\n${DETAIL("telemetry", "ui")}\nPulse interval: 8 → 3\n${DETAIL("telemetryInterval", 3)}\n\nReloading replaces session-only Freehand changes; discovery changes require restart.`,
  );
  assert.match(message, /Saved agents = main=balanced, telemetry = ui, telemetryInterval = 3/);
  assert.match(message, /Saved\/native preferences applied/);
  const snapshot = j(await h.run("settings status"));
  assert.equal(snapshot.settings.preferences.agents, "main=balanced");
  assert.equal(snapshot.settings.preferences.telemetry, "ui");
  assert.equal(snapshot.settings.preferences.telemetryInterval, 3);
  assert.equal(snapshot.live.prompt, "minimal");
  assert.equal(snapshot.live.interval, 3);
});

test("native settings confirmation keeps non-default previous values exact", async (t) => {
  const h = await host(t, {
    ui: true,
    config: { agents: "main=balanced", telemetry: "manual", telemetryInterval: 12 },
  });
  h.formQueue.push({ data: { agents: "main", telemetry: "inherit", telemetryInterval: 8 } });
  h.confirmQueue.push(true);
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  await h.run("settings advanced");
  const confirms = h.dialogs.filter((dialog) => dialog.title.startsWith("Save Freehand plugin setting"));
  assert.equal(confirms.length, 1);
  assert.equal(confirms[0].title, "Save Freehand plugin settings");
  assert.deepEqual(confirms[0].message.split("\n").filter(Boolean), [
    "Save to your OMP user preferences for omp-freehand?",
    "Agents: main=balanced → main",
    DETAIL("agents", "main"),
    "Telemetry: Manual → Inherit",
    DETAIL("telemetry", "inherit"),
    "Pulse interval: 12 → 8",
    DETAIL("telemetryInterval", 8),
    "Pulse interval = 8 is saved, but applies only when Telemetry is Auto, UI only, or Meter.",
    "Reloading replaces session-only Freehand changes; discovery changes require restart.",
  ]);
  assert.deepEqual(
    h.writes.map(({ key, value }) => [key, value]),
    [
      ["agents", "main"],
      ["telemetry", "inherit"],
      ["telemetryInterval", 8],
    ],
  );
});

test("native settings form reports first writer failure without reload or success", async (t) => {
  const attempts = [];
  const h = await host(t, {
    ui: true,
    config: { telemetryInterval: 8 },
    writeSetting: async (name, cwd, key, value) => {
      attempts.push({ name, cwd, key, value });
      throw new Error("disk full");
    },
  });
  h.formQueue.push({ data: { agents: "main=balanced", telemetryInterval: 3 } });
  h.confirmQueue.push(true);
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  const message = await h.run("settings advanced");
  assert.deepEqual(attempts, [{ name: "omp-freehand", cwd: h.dir, key: "agents", value: "main=balanced" }]);
  assert.equal(h.writes.length, 0);
  assert.equal(h.settingsReads, 3);
  assert.equal(h.config.agents, undefined);
  assert.match(message, /could not save agents/i);
  assert.match(message, /disk full/);
  assert.doesNotMatch(message, /Saved agents/);
  assert.match(await h.run("status"), /stock OMP for this session/);
});

test("native settings form reports later writer failure, stops, and reloads saved keys", async (t) => {
  const attempts = [];
  const h = await host(t, {
    ui: true,
    config: { telemetry: "inherit", telemetryInterval: 8 },
    writeSetting: async (name, cwd, key, value) => {
      attempts.push({ name, cwd, key, value });
      if (key === "telemetry") throw new Error("disk full");
      h.setConfig({ ...h.config, [key]: value });
    },
  });
  h.formQueue.push({ data: { telemetryInterval: 3, telemetry: "ui", agents: "main=balanced" } });
  h.confirmQueue.push(true);
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  const message = await h.run("settings advanced");
  assert.deepEqual(
    attempts.map(({ key, value }) => [key, value]),
    [
      ["agents", "main=balanced"],
      ["telemetry", "ui"],
    ],
  );
  assert.equal(h.settingsReads, 4);
  assert.equal(h.config.agents, "main=balanced");
  assert.equal(h.config.telemetry, "inherit");
  assert.equal(h.config.telemetryInterval, 8);
  assert.match(
    message,
    /^Saved agents = main=balanced\. Freehand could not save telemetry: (?:Error: )?disk full\. No remaining settings were attempted\./,
  );
  assert.doesNotMatch(message, /Saved telemetry/);
  assert.doesNotMatch(message, /Saved telemetryInterval/);
  assert.match(await h.run("status"), /prompt=minimal/);
  assert.equal(j(await h.run("settings status")).settings.preferences.agents, "main=balanced");
});

test("native settings form reports a project override after saving and reloading", async (t) => {
  const writes = [];
  const h = await host(t, {
    ui: true,
    config: { agents: "main=native" },
    writeSetting: async (name, cwd, key, value) => {
      writes.push({ name, cwd, key, value });
    },
  });
  h.formQueue.push({ data: { agents: "main=balanced" } });
  h.confirmQueue.push(true);
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  const message = await h.run("settings advanced");
  assert.deepEqual(writes, [{ name: "omp-freehand", cwd: h.dir, key: "agents", value: "main=balanced" }]);
  assert.equal(h.settingsReads, 4);
  assert.doesNotMatch(message, /Saved agents/);
  assert.match(message, /Not kept: agents\. OMP read back different values right after writing them/);
  assert.match(await h.run("status"), /prompt=normal/);
});

test("a reset whose keys another OMP session rewrites from an older copy reports exactly the lost keys", async (t) => {
  const saved = { agents: "main=freehand", toolProfile: "hybrid", promptMode: "freehand", telemetry: "auto" };
  const fields = Object.keys(saved);
  let h;
  let written = 0;
  h = await host(t, {
    ui: true,
    config: { ...saved },
    // OMP rewrites the whole settings file. After Freehand's last write, another
    // OMP session saves its older copy, restoring two of the previous values.
    writeSetting: async (_name, _cwd, key, value) => {
      h.setConfig({ ...h.config, [key]: value });
      if (++written === fields.length) h.setConfig({ ...h.config, agents: "main=freehand", telemetry: "auto" });
    },
  });
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  h.formQueue.push({ data: Object.fromEntries(fields.map((key) => [key, key === "agents" ? "main" : "inherit"])) });
  h.confirmQueue.push(true);
  const message = await h.run("settings advanced");
  assert.equal(written, fields.length);
  assert.match(message, /^Saved promptMode = inherit, toolProfile = inherit\. /);
  assert.match(message, /Not kept: agents, telemetry\. /);
});

test("a save that OMP keeps reports no lost keys", async (t) => {
  const h = await host(t, { ui: true, config: { agents: "main=freehand", telemetry: "auto" } });
  h.formQueue.push({ data: { agents: "main", telemetry: "inherit" } });
  h.confirmQueue.push(true);
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  const message = await h.run("settings advanced");
  assert.match(message, /Saved agents = main, telemetry = inherit\./);
  assert.doesNotMatch(message, /Not kept/);
  assert.deepEqual(h.config, { agents: "main", telemetry: "inherit" });
});

test("a write is not reported as saved if OMP cannot read it back", async (t) => {
  let h;
  h = await host(t, {
    ui: true,
    config: { agents: "main=native" },
    writeSetting: async () => h.setConfig(new Error("read unavailable after write")),
  });
  h.queue.push((options) => options.find((option) => option.startsWith("All settings")));
  h.formQueue.push({ data: { agents: "main=balanced" } });
  h.confirmQueue.push(true);
  const message = await h.run("settings advanced");
  assert.doesNotMatch(message, /Saved agents/);
  assert.match(message, /Could not verify: agents/);
  assert.match(message, /live configuration unchanged/i);
  assert.equal(h.notifications.at(-1).type, "warning");
  assert.match(await h.run("status"), /preset=native/);
});
