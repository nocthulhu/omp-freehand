import assert from "node:assert/strict";
import test from "node:test";
import {
  ACTIVE_PRESET_BASES,
  PRESET_OVERRIDE_KEYS,
  SETTINGS_SCHEMA,
  parseCustomPresets,
  formatCustomPresets,
  customPresetNameError,
  presetReferences,
  renamedPresetReferences,
  presetBaseValue,
  agentsWithMainPreset,
  resolvedPresetPreferences,
  resolveModeSettings,
  targetShadowingNotes,
  routingWarnings,
  classifyModelInventory,
  settingsConflictKeys,
  describeTargetPreset,
} from "../src/settings.ts";
import { presetDiff, managePresets } from "../src/ui.ts";

test("override keys exclude routing, discovery and the preset list itself", () => {
  for (const key of ["preset", "agents", "models", "customPresets", "discovery"])
    assert.ok(!PRESET_OVERRIDE_KEYS.includes(key), key);
  assert.ok(PRESET_OVERRIDE_KEYS.includes("compaction"));
});

test("every override value the editor can offer survives a format/parse round trip", () => {
  for (const base of ACTIVE_PRESET_BASES) {
    const overrides = {};
    for (const key of PRESET_OVERRIDE_KEYS) {
      const field = SETTINGS_SCHEMA[key];
      overrides[key] =
        field.type === "number"
          ? field.max
          : field.type === "boolean"
            ? false
            : field.values.filter((value) => value !== "inherit").at(-1);
    }
    const text = formatCustomPresets(new Map([[`p-${base}`, { base, overrides }]]));
    const parsed = parseCustomPresets(text);
    assert.ok(!("error" in parsed), `${base}: ${parsed.error}`);
    assert.deepEqual(parsed.get(`p-${base}`), { base, overrides });
  }
  assert.equal(formatCustomPresets(new Map()), "");
});

test("base values match what a session resolves for the built-in preset", () => {
  for (const base of ACTIVE_PRESET_BASES) {
    const mode = resolveModeSettings(resolvedPresetPreferences({}, { preset: base, source: "session" }));
    assert.equal(presetBaseValue(base, "compaction"), mode.compactionMode, base);
    assert.equal(presetBaseValue(base, "contextAccess"), mode.contextAccess, base);
  }
  assert.equal(presetBaseValue("freehand", "toolProfile"), "bash");
  assert.equal(presetBaseValue("native", "toolProfile"), "native");
});

test("name rules match the parser", () => {
  assert.equal(customPresetNameError("my-fh"), null);
  assert.match(customPresetNameError("freehand-core"), /built-in/);
  assert.match(customPresetNameError("auto"), /built-in/);
  assert.match(customPresetNameError("a b"), /lowercase/);
  assert.match(customPresetNameError("x", ["x"]), /already exists/);
});

test("references and renames cover default, agent and model rules only where they name the preset", () => {
  const prefs = {
    customPresets: "fh=freehand;other=freehand-core",
    agents: "main=fh,task=other,scout",
    models: "@task=fh,*gpt*=other",
  };
  assert.deepEqual(presetReferences(prefs, "fh"), ["Agents rule main=fh", "Models rule @task=fh"]);
  assert.deepEqual(presetReferences(prefs, "nothing"), []);
  assert.deepEqual(renamedPresetReferences(prefs, "fh", "shell"), {
    agents: "main=shell,task=other,scout",
    models: "@task=shell,*gpt*=other",
  });
  assert.deepEqual(renamedPresetReferences({ customPresets: "fh=freehand" }, "fh", "shell"), {});
  assert.equal(agentsWithMainPreset({ customPresets: "fh=freehand" }, "fh"), "main=fh");
  assert.equal(agentsWithMainPreset({ customPresets: "fh=freehand", agents: "task" }, "fh"), "main=fh,task");
});

test("review diff names the base value a removed override falls back to", () => {
  const before = { base: "freehand", overrides: { compaction: "native" } };
  assert.deepEqual(presetDiff(before, { base: "freehand", overrides: {} }), [
    "Compaction: Native → same as freehand (FreeHand)",
  ]);
  assert.deepEqual(presetDiff(before, before), []);
  assert.deepEqual(presetDiff(before, { base: "freehand-core", overrides: { compaction: "native" } }), [
    "Based on: freehand → freehand-core",
  ]);
});

test("an unreadable saved preset list is reported instead of overwritten", async () => {
  const notes = [];
  const ctx = {
    hasUI: true,
    ui: {
      select: async () => {
        throw new Error("opened");
      },
      notify: (message, level) => notes.push({ message, level }),
    },
  };
  assert.equal(await managePresets(ctx, { customPresets: "broken" }), undefined);
  assert.equal(notes[0].level, "warning");
});

// ---- Phase 1: active session pins, exact-target shadowing, inventory classification, conflict guards ----

// Model > Role: the saved targetConfigs document keys exact configs by kind, `model` and `role`.
const targetConfigsText = (roleEntries = {}, modelEntries = {}) =>
  JSON.stringify({ model: modelEntries, role: roleEntries });

const nativeSnapshot = (preferences = {}, ignored = []) => ({
  status: "native",
  preferences,
  ignored,
});

test("presetReferences reports active session pins from Maps, arrays and sets without changing saved output", () => {
  const prefs = {
    customPresets: "fh=freehand;other=freehand-core",
    agents: "main=fh,task=other,scout",
    models: "@task=fh,*gpt*=other",
  };
  const savedOnly = presetReferences(prefs, "fh");
  assert.deepEqual(savedOnly, ["Agents rule main=fh", "Models rule @task=fh"]);

  // Omitting the third argument is byte-for-byte the historic output.
  assert.deepEqual(presetReferences(prefs, "fh", undefined), savedOnly);
  assert.deepEqual(presetReferences(prefs, "nothing"), []);

  // A Map's values are the pinned preset names; other presets are ignored.
  const onePinMap = new Map([
    ["session-a", "fh"],
    ["session-b", "other"],
  ]);
  assert.deepEqual(presetReferences(prefs, "fh", onePinMap), [...savedOnly, "1 active session (/freehand preset)"]);

  const twoPinMap = new Map([
    ["session-a", "fh"],
    ["session-b", "fh"],
    ["session-c", "other"],
  ]);
  assert.deepEqual(presetReferences(prefs, "fh", twoPinMap), [...savedOnly, "2 active sessions (/freehand preset)"]);

  // Plain arrays and Sets iterate preset names directly.
  assert.deepEqual(presetReferences(prefs, "fh", ["other", "fh"]), [
    ...savedOnly,
    "1 active session (/freehand preset)",
  ]);
  assert.deepEqual(presetReferences(prefs, "fh", new Set(["fh", "fh", "other"])), [
    ...savedOnly,
    "1 active session (/freehand preset)",
  ]);
  assert.deepEqual(presetReferences(prefs, "fh", ["fh", "fh"]), [...savedOnly, "2 active sessions (/freehand preset)"]);

  // Pins for a preset with no saved references still surface on their own,
  // and an empty iterable adds nothing.
  assert.deepEqual(presetReferences({ agents: "main" }, "fh", ["fh", "fh", "fh"]), [
    "3 active sessions (/freehand preset)",
  ]);
  assert.deepEqual(presetReferences(prefs, "fh", []), savedOnly);
  assert.deepEqual(presetReferences(prefs, "fh", new Map()), savedOnly);
});

test("targetShadowingNotes on a model target: a model config outranks the roles bound to that model, and they never merge", () => {
  const roleAndModel = {
    targetConfigs: targetConfigsText({ smol: "balanced", task: "freehand" }, { "test/m": "freehand" }),
  };
  const notes = targetShadowingNotes(roleAndModel, { kind: "model", id: "test/m" }, { smol: "test/m", task: "test/m" });
  assert.equal(notes.length, 1);
  assert.equal(
    notes[0],
    "Role configs @smol, @task are not used on this model: a model config outranks role configs (they do not merge).",
  );

  // A single bound role config uses the singular wording.
  const single = { targetConfigs: targetConfigsText({ smol: "balanced" }, { "test/m": "freehand" }) };
  const singleNotes = targetShadowingNotes(single, { kind: "model", id: "test/m" }, { smol: "test/m" });
  assert.equal(singleNotes.length, 1);
  assert.match(singleNotes[0], /^Role config @smol is not used on this model: a model config outranks role configs/);

  // Configured roles that are not bound to this model are only a general precedence note.
  const unbound = { targetConfigs: targetConfigsText({ smol: "balanced" }, { "test/m": "freehand" }) };
  const unboundNotes = targetShadowingNotes(unbound, { kind: "model", id: "test/m" }, {});
  assert.equal(unboundNotes.length, 1);
  assert.match(unboundNotes[0], /^Model configs outrank role configs: a session on this model uses this config/);
  assert.match(unboundNotes[0], /\(they do not merge\)\.$/);

  // No configured roles at all: nothing to say.
  const noRoles = { targetConfigs: targetConfigsText({}, { "test/m": "freehand" }) };
  assert.deepEqual(targetShadowingNotes(noRoles, { kind: "model", id: "test/m" }, {}), []);
});

test("targetShadowingNotes on a role target names the model config that outranks it and roles sharing its model", () => {
  const prefs = { targetConfigs: targetConfigsText({ smol: "balanced", task: "freehand" }, { "test/m": "freehand" }) };
  const notes = targetShadowingNotes(prefs, { kind: "role", id: "smol" }, { smol: "test/m", task: "test/m" });
  assert.equal(notes.length, 2);
  assert.equal(notes[0], "The model config for test/m outranks this role config on that model (they do not merge).");
  assert.equal(
    notes[1],
    "Roles @task also run test/m. Where more than one of them has a config, the first configured role matched by a session wins (they do not merge).",
  );

  // A shared model with no configured sibling role: the config simply applies to the sibling too.
  const shared = { targetConfigs: targetConfigsText({ smol: "balanced" }, {}) };
  assert.deepEqual(targetShadowingNotes(shared, { kind: "role", id: "smol" }, { smol: "test/x", task: "test/x" }), [
    "Roles @task also run test/x, so this config applies to them too whenever that model runs.",
  ]);

  // A role with no model binding has no binding-based notes.
  assert.deepEqual(targetShadowingNotes(shared, { kind: "role", id: "smol" }, {}), []);
  // A model config does not shadow a role target unless it is bound to that role's model.
  const modelOnly = { targetConfigs: targetConfigsText({ smol: "balanced" }, { "test/m": "freehand" }) };
  assert.deepEqual(targetShadowingNotes(modelOnly, { kind: "role", id: "smol" }, {}), []);
});

test("targetShadowingNotes adds the global toolProfile=off safety floor and otherwise stays empty", () => {
  const floorText =
    "Global toolProfile=off is active as a safety floor: non-stock presets and target configs cannot widen tools until toolProfile is changed.";

  // The floor applies on a model target too, after the role precedence note.
  const withRoles = { targetConfigs: targetConfigsText({ smol: "balanced" }), toolProfile: "off" };
  const modelNotes = targetShadowingNotes(withRoles, { kind: "model", id: "test/model" }, {});
  assert.equal(modelNotes.length, 2);
  assert.match(modelNotes[0], /^Model configs outrank role configs/);
  assert.equal(modelNotes[1], floorText);

  // The floor applies on a role target too, with the model shadowing note first.
  const withModels = {
    targetConfigs: targetConfigsText({ smol: "balanced" }, { "test/model": "freehand" }),
    toolProfile: "off",
  };
  const roleNotes = targetShadowingNotes(withModels, { kind: "role", id: "smol" }, { smol: "test/model" });
  assert.equal(roleNotes.length, 2);
  assert.match(roleNotes[0], /^The model config for test\/model outranks this role config/);
  assert.equal(roleNotes[1], floorText);

  // Floor alone when there is no exact-target shadowing.
  assert.deepEqual(targetShadowingNotes({ toolProfile: "off" }, { kind: "model", id: "test/model" }), [floorText]);

  // No exact configs and no off floor: nothing to say for either target kind.
  assert.deepEqual(targetShadowingNotes({}, { kind: "model", id: "test/model" }), []);
  assert.deepEqual(targetShadowingNotes({}, { kind: "role", id: "smol" }), []);
});

test("describeTargetPreset labels each target config inline: inherit, Full OMP, a saved preset name, a built-in name, or built-in plus its override count", () => {
  const prefs = { customPresets: "quiet=freehand+compaction:native" };
  const saved = parseCustomPresets("x=freehand+compaction:native").get("x");

  assert.equal(describeTargetPreset(prefs, undefined), "inherit");
  assert.equal(describeTargetPreset(prefs, "stock"), "Full OMP");
  // A config whose effective settings match a saved custom preset shows that preset's exact name.
  assert.equal(describeTargetPreset(prefs, saved), "quiet");
  // A built-in with no matching saved preset shows its name; overrides add a count.
  assert.equal(describeTargetPreset(prefs, parseCustomPresets("x=freehand").get("x")), "Pure Freehand");
  assert.equal(
    describeTargetPreset(prefs, parseCustomPresets("x=guided+compaction:native+editTiming:cache-aware").get("x")),
    "Guided OMP +2",
  );
  // Without the saved preset, the same overrides fall back to the built-in name plus the count.
  assert.equal(describeTargetPreset({}, saved), "Pure Freehand +1");
});

test("routingWarnings includes the exact precedence warnings only when exact configs coexist with the configs or Models rules they outrank", () => {
  // Exact model and exact role configs: the model config outranks the role config.
  const exactBoth = {
    agents: "main",
    targetConfigs: targetConfigsText({ smol: "freehand" }, { "test/model": "balanced" }),
  };
  const bothWarnings = routingWarnings(exactBoth);
  const exactBothWarning = bothWarnings.find((warning) => warning.includes("outrank exact role configs"));
  assert.ok(exactBothWarning, bothWarnings.join("\n"));
  assert.equal(
    exactBothWarning,
    "Freehand routing: exact model configs (test/model) outrank exact role configs (smol) on sessions running those models (they do not merge).",
  );

  // An exact model config plus valid Models rules warns that the rule for that model has no effect.
  const modelWithRules = {
    agents: "main",
    models: "*gpt*=freehand",
    targetConfigs: targetConfigsText({}, { "test/model": "freehand" }),
  };
  const modelRuleWarning = routingWarnings(modelWithRules).find((warning) => warning.includes("outrank Models rules"));
  assert.ok(modelRuleWarning);
  assert.match(
    modelRuleWarning,
    /exact model configs \(test\/model\) outrank Models rules on sessions running those models \(they do not merge\), so a rule for the same model has no effect there\./,
  );

  // Exact role configs plus valid Models rules warn that the roles outrank the rules when they run.
  const roleWithRules = {
    agents: "main",
    models: "*gpt*=freehand",
    targetConfigs: targetConfigsText({ smol: "freehand" }),
  };
  assert.ok(
    routingWarnings(roleWithRules).includes(
      "Freehand routing: exact role configs (smol) outrank Models rules when those roles run (they do not merge).",
    ),
  );

  // Multiple exact roles are listed in saved order with the plural wording.
  const plural = {
    agents: "main",
    targetConfigs: targetConfigsText({ smol: "freehand", task: "balanced" }, { "test/model": "freehand" }),
  };
  const pluralWarning = routingWarnings(plural).find((warning) => warning.includes("outrank exact role configs"));
  assert.ok(pluralWarning);
  assert.match(pluralWarning, /exact model configs \(test\/model\) outrank exact role configs \(smol, task\)/);

  // No exact model configs: the model-over-role warning is absent even with exact roles.
  const noExactModels = {
    agents: "main",
    targetConfigs: targetConfigsText({ smol: "freehand" }, {}),
  };
  assert.equal(
    routingWarnings(noExactModels).some((warning) => warning.includes("outrank exact role configs")),
    false,
  );

  // Exact role configs alone (no exact models and no Models rules) have nothing to outrank.
  const rolesAlone = {
    agents: "main",
    targetConfigs: targetConfigsText({ smol: "freehand" }),
  };
  assert.equal(
    routingWarnings(rolesAlone).some((warning) => warning.includes("outrank")),
    false,
  );
});

test("classifyModelInventory trims, dedupes and separates canonical provider/id models from bare or malformed ids", () => {
  const result = classifyModelInventory([
    "  openai/gpt-5  ",
    "openai/gpt-5",
    "anthropic/claude-sonnet",
    "gpt-5",
    "provider/",
    "/model",
    "bad id/model",
    "slash/no spaces allowed",
    "",
    "   ",
  ]);
  assert.deepEqual(result.valid, ["openai/gpt-5", "anthropic/claude-sonnet"]);
  assert.deepEqual(result.bare, ["gpt-5", "provider/", "/model", "bad id/model", "slash/no spaces allowed"]);

  // Trimming happens before dedupe, so padded repeats collapse to one entry.
  const trimmedDedupe = classifyModelInventory(["  test/model ", "test/model", "  test/model"]);
  assert.deepEqual(trimmedDedupe, { valid: ["test/model"], bare: [] });

  // Non-string entries and missing input are ignored rather than throwing.
  assert.deepEqual(classifyModelInventory(undefined), { valid: [], bare: [] });
  assert.deepEqual(classifyModelInventory(), { valid: [], bare: [] });
  // @ts-expect-error runtime guard for mixed inventory values
  assert.deepEqual(classifyModelInventory(["ok/model", 42, null, "", "bare"]), { valid: ["ok/model"], bare: ["bare"] });
});

test("settingsConflictKeys returns ok when untouched native settings match the latest snapshot", () => {
  const before = nativeSnapshot({ agents: "main", models: "", customPresets: "" });
  const latest = nativeSnapshot({ agents: "main", models: "", customPresets: "" });
  assert.deepEqual(settingsConflictKeys(before, latest, ["agents"]), { ok: true });
  assert.deepEqual(settingsConflictKeys(before, latest, []), { ok: true });
});

test("settingsConflictKeys fails closed when native settings are unavailable", () => {
  const before = nativeSnapshot({ agents: "main=freehand" });
  const latest = { status: "unavailable", preferences: { agents: "main=freehand" }, ignored: [] };
  const result = settingsConflictKeys(before, latest, ["agents"]);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.reason, "Native plugin settings became unavailable while the editor was open.");
  assert.deepEqual(result.keys, []);
});

test("settingsConflictKeys detects external changes and ignored keys for every editor-owned field", () => {
  // The editor-owned routing and config fields. There is no myConfig document any more.
  const keys = ["customPresets", "targetConfigs", "agents", "models"];
  for (const key of keys) {
    const before = nativeSnapshot({ [key]: "before-value" });
    const changed = nativeSnapshot({ [key]: "after-value" });
    const result = settingsConflictKeys(before, changed, [key]);
    assert.equal(result.ok, false, `${key} external change must conflict`);
    if (result.ok) continue;
    assert.ok(result.keys.includes(key), result.keys.join(","));
    assert.match(result.reason, /Saved settings changed externally/);
    assert.match(result.reason, new RegExp(key));

    // An ignored (unreadable/invalid) latest value for a touched key conflicts
    // even if the projected preference text happens to match.
    const ignored = nativeSnapshot({ [key]: "before-value" }, [key]);
    const ignoredResult = settingsConflictKeys(before, ignored, [key]);
    assert.equal(ignoredResult.ok, false, `${key} ignored must conflict`);
    if (ignoredResult.ok) continue;
    assert.ok(ignoredResult.keys.includes(key), ignoredResult.keys.join(","));
  }
});

test("settingsConflictKeys guards all routing and target-config fields bidirectionally", () => {
  const keys = ["customPresets", "targetConfigs", "agents", "models"];
  const basePrefs = {
    customPresets: "fh=freehand",
    targetConfigs: JSON.stringify({ model: {}, role: {} }),
    agents: "main=freehand",
    models: "*gpt*=balanced",
  };
  const changedValues = {
    customPresets: "other=freehand-core",
    targetConfigs: JSON.stringify({ model: { "test/model": "balanced" }, role: {} }),
    agents: "main=balanced",
    models: "*opus*=freehand",
  };

  // Touching any member guards every other member against concurrent edits.
  for (const touchedKey of keys) {
    for (const changedKey of keys) {
      if (touchedKey === changedKey) continue;
      const before = nativeSnapshot(basePrefs);
      const latest = nativeSnapshot({ ...basePrefs, [changedKey]: changedValues[changedKey] });
      const result = settingsConflictKeys(before, latest, [touchedKey]);
      assert.equal(result.ok, false, `${touchedKey} touch must guard ${changedKey}`);
      if (result.ok) continue;
      assert.deepEqual(result.keys, [changedKey]);
    }
  }

  // No false conflict when the shared routing document is unchanged.
  const sameBefore = nativeSnapshot(basePrefs);
  const sameLatest = nativeSnapshot({ ...basePrefs });
  for (const touchedKey of keys)
    assert.deepEqual(settingsConflictKeys(sameBefore, sameLatest, [touchedKey]), { ok: true });

  // The legacy global `preset` setting is gone: it neither routes nor guards.
  assert.equal("preset" in SETTINGS_SCHEMA, false);
  const legacyBefore = nativeSnapshot({ ...basePrefs, preset: "freehand" });
  const legacyLatest = nativeSnapshot({ ...basePrefs, preset: "balanced" });
  assert.deepEqual(settingsConflictKeys(legacyBefore, legacyLatest, ["agents"]), { ok: true });
});
