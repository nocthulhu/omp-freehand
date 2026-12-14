import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import {
  validateNativePreferences,
  resolvePreferences,
  readNativeSettings,
  SETTINGS_SCHEMA,
  loadMode,
  effectiveUi,
} from "../src/settings.ts";
import { SETTING_DOCS } from "../src/setting-docs.ts";
import { readInterventionSettings } from "../src/interventions.ts";
import { host, j } from "./helpers/freehand-host.mjs";

test("every setting and choice is documented, and the manifest carries the full text", () => {
  const m = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url)));
  assert.equal(m.version, "1.0.4");
  for (const [key, field] of Object.entries(SETTINGS_SCHEMA)) {
    const doc = SETTING_DOCS[key];
    assert.ok(doc?.label && doc.help.length >= 40, `${key} needs a label and a real explanation`);
    const values = field.type === "enum" ? field.values : field.type === "boolean" ? ["true", "false"] : [];
    for (const value of values) {
      const choice = doc.choices?.[value];
      assert.ok(
        choice?.name && choice.description && choice.detail,
        `${key}=${value} needs name, description and detail`,
      );
      assert.ok(
        field.description.includes(`${value}: ${choice.detail}`),
        `manifest description for ${key} explains ${value}`,
      );
    }
    if (doc.choices)
      assert.deepEqual(Object.keys(doc.choices).sort(), [...values].sort(), `${key} documents exactly its values`);
    assert.ok(field.description.startsWith(doc.help));
    assert.equal(
      m.omp.settings[key].description,
      field.description,
      `package.json description for ${key} is regenerated`,
    );
  }
});

test("manifest matches native preference schema", () => {
  const m = j(fs.readFileSync(new URL("../package.json", import.meta.url)));
  assert.deepEqual(Object.keys(m.omp.settings).sort(), Object.keys(SETTINGS_SCHEMA).sort());
  for (const [k, s] of Object.entries(SETTINGS_SCHEMA)) {
    const x = m.omp.settings[k];
    assert.equal(x.type, s.type);
    assert.equal(x.default, s.default);
    if (s.type === "enum") assert.deepEqual(x.values, s.values);
    if (s.type === "number") {
      assert.equal(x.min, s.min);
      assert.equal(x.max, s.max);
    }
  }
});

test("preferences reject malformed and ignore grants", () => {
  const r = validateNativePreferences({
    preset: "balanced",
    telemetryInterval: 2.5,
    contextEditing: "pause",
    statusIndicator: "true",
    effortGrant: { modelKey: "test/model", ceiling: "max" },
    dynamicGrant: ["bash"],
    unknown: 123,
  });
  assert.deepEqual(r.preferences, {}, "a legacy saved preset is dropped silently");
  assert.deepEqual(r.ignored.sort(), ["contextEditing", "statusIndicator", "telemetryInterval"]);
});

test("preset off stays off and native preferences never carry an effort grant or a legacy preset", () => {
  assert.equal(resolvePreferences({ preset: "off", toolProfile: "native" }).profile, "off");
  assert.equal(resolvePreferences({ preset: "raw", toolProfile: "off" }).profile, "off");
  const r = validateNativePreferences({
    preset: "balanced",
    agents: "main=balanced",
    effortGrant: { modelKey: "test/model", ceiling: "max" },
  });
  assert.equal(r.preferences.effortGrant, undefined);
  assert.equal("preset" in r.preferences, false);
  assert.deepEqual(r.ignored, [], "a legacy saved preset never marks the snapshot invalid");
  assert.equal(r.status, "native");
  assert.equal(r.preferences.agents, "main=balanced");
});

test("native read fails closed when the reader throws or is absent", async () => {
  assert.equal(
    (
      await readNativeSettings(".", async () => {
        throw Error("missing");
      })
    ).status,
    "unavailable",
  );
  assert.equal((await readNativeSettings(".")).status, "unavailable");
  assert.equal((await readNativeSettings(".", async () => ({ telemetry: "ui" }))).preferences.telemetry, "ui");
  assert.equal(
    (await readNativeSettings(".", undefined, { getPluginSettings: async () => ({ telemetry: "ui" }) })).preferences
      .telemetry,
    "ui",
  );
});

test("native discovery environment override and numeric defaults", () => {
  assert.equal(loadMode({ discovery: "discoverable" }, "0"), "essential");
  assert.equal(loadMode({}, "1"), "discoverable");
  assert.equal(loadMode({ discovery: "discoverable" }, ""), "discoverable");
  assert.equal(effectiveUi({}).telemetryInterval, 8);
});

test("native settings apply, no writes or grants, manual reload only", async (t) => {
  const h = await host(t, {
    config: {
      agents: "main=balanced",
      telemetryInterval: 3,
      discovery: "discoverable",
      effortGrant: { modelKey: "test/model", ceiling: "max" },
    },
  });
  assert.equal(h.tools.freehand_context.loadMode, "discoverable");
  assert.match(await h.run("status"), /prompt=minimal/);
  assert.match(await h.run("status"), /effort=off/);
  await h.prep();
  await h.prep();
  assert.equal(h.settingsReads, 1);
  h.setConfig({ agents: "main=raw", telemetry: "manual" });
  await h.run("settings reload");
  assert.match(await h.run("status"), /prompt=raw/);
  assert.equal(h.settingsReads, 2);
  assert.equal(h.tools.freehand_context.loadMode, "discoverable");
});

test("unavailable native settings leave inherit stock and reload preserves a session preset", async (t) => {
  const h = await host(t, { config: Error("unavailable") });
  assert.equal(h.tools.freehand_context, undefined);
  assert.match(await h.run("status"), /stock OMP for this session/);
  await h.run("preset raw");
  assert.match(await h.run("status"), /preset=raw;/);
  await h.run("settings reload");
  assert.match(await h.run("status"), /preset=raw;/);
});

test("native settings status is read-only and avoids unverified deep-link methods", async (t) => {
  const h = await host(t, { ui: true, config: { agents: "main=balanced" } });
  let called = 0;
  h.ctx.ui.openPluginSettings = async () => {
    called++;
    throw Error("unverified API");
  };
  const st = j(await h.run("settings status"));
  assert.equal(st.settings.preferences.agents, "main=balanced");
  assert.equal(st.live.prompt, "minimal");
  assert.match(await h.run("status"), /prompt=minimal/);
  assert.equal(called, 0);
  assert.equal(h.dialogs.length, 0);
  assert.equal(h.writes.length, 0);
  assert.equal(h.settingsReads, 1);
});

test("intervention settings reader handles unset, safe tokens, malformed values, and errors", () => {
  const handles = {
    "advisor.enabled": { provenance: () => "project", get: () => true },
    "advisor.reviewMode": { provenance: () => "default", get: () => null },
    "advisor.continueSeverity": { provenance: () => "global", get: () => "anthropic/claude-sonnet:4" },
    "todo.reminders": { provenance: () => "env", get: () => "bad\nsecret value" },
    "todo.midRunNudges": {
      provenance: () => "overlay",
      get: () => {
        throw Error("boom");
      },
    },
    "ttsr.enabled": { get: "not-a-fn" },
  };
  const out = readInterventionSettings({}, (id) => handles[id]);
  assert.deepEqual(out["advisor.enabled"], { status: "read", value: true, provenance: "project" });
  assert.deepEqual(out["advisor.reviewMode"], { status: "unset", provenance: "default" });
  assert.deepEqual(out["advisor.continueSeverity"], {
    status: "read",
    value: "anthropic/claude-sonnet:4",
    provenance: "global",
  });
  assert.deepEqual(out["todo.reminders"], { status: "unavailable", provenance: "env" });
  assert.deepEqual(out["todo.midRunNudges"], { status: "unavailable", provenance: "overlay" });
  assert.deepEqual(out["ttsr.enabled"], { status: "unavailable" });
  assert.deepEqual(out["ratchet.enabled"], { status: "unknown-setting" });
});
