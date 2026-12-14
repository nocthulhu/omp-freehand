import assert from "node:assert/strict";
import test from "node:test";
import {
  PLUGIN_NAME,
  SETTINGS_SCHEMA,
  PRESET_SPECTRUM,
  ACTIVE_PRESET_BASES,
  PRESETS,
  parseCustomPresets,
  parseAgentScope,
  formatAgentScope,
  parseModelRules,
  matchModelRule,
  sessionPreset,
  agentInScope,
  validateNativePreferences,
  exactConfigTarget,
  nativeTextError,
  resolvedPresetPreferences,
  routingWarnings,
  writeNativeSetting,
  resolvePreferences,
} from "../src/settings.ts";

const customText = "lean=freehand+compaction:native+editTiming:cache-aware;other=freehand-core+meterStyle:percent";
const parseCustom = (text) => {
  const parsed = parseCustomPresets(text);
  assert(parsed instanceof Map);
  return parsed;
};

test("custom preset parser accepts active built-in bases and validates override values", () => {
  const parsed = parseCustom(customText);
  assert.deepEqual(
    [...parsed],
    [
      ["lean", { base: "freehand", overrides: { compaction: "native", editTiming: "cache-aware" } }],
      ["other", { base: "freehand-core", overrides: { meterStyle: "percent" } }],
    ],
  );
  assert.deepEqual([...parseCustomPresets("")], []);
  assert.equal(SETTINGS_SCHEMA.customPresets.type, "string");
  assert.equal(SETTINGS_SCHEMA.customPresets.default, "");
  for (const text of [
    "quiet=stock",
    "quiet=off",
    "second=lean",
    "quiet=unknown",
    "quiet=freehand+compaction:invalid",
    "quiet=freehand+compactionReserve:49",
    "quiet=freehand+telemetryInterval:1.5",
    "quiet=freehand+promptProjectContext:yes",
    "quiet=freehand+agents:main",
    "quiet=freehand+models:*opus*=raw",
    "quiet=freehand+preset:freehand-core",
    "quiet=freehand+customPresets:other=freehand-core",
    "quiet=freehand+discovery:discoverable",
    "quiet=freehand+effortGrant:high",
    "quiet=freehand;quiet=freehand-core",
    "auto=freehand",
    "bad name=freehand",
    "quiet=freehand++compaction:native",
    "quiet=freehand+compaction",
  ])
    assert.equal("error" in parseCustomPresets(text), true, text);
  const prototypeNames = parseCustom("__proto__=freehand;constructor=freehand-core;prototype=balanced");
  assert.equal(prototypeNames.get("__proto__")?.base, "freehand");
  assert.equal(prototypeNames.get("constructor")?.base, "freehand-core");
  assert.equal(prototypeNames.get("prototype")?.base, "balanced");
});

test("custom preset names resolve in agent and model rules only with supplied definitions", () => {
  const custom = parseCustom("quiet=freehand");
  assert.equal("error" in parseAgentScope("main=quiet"), true);
  assert.equal("error" in parseModelRules("@smol=quiet"), true);
  const scope = parseAgentScope("main=quiet", custom);
  const prototypeRefs = parseAgentScope(
    "main=__proto__,task=constructor",
    parseCustom("__proto__=freehand;constructor=freehand-core;prototype=balanced"),
  );
  assert.equal(prototypeRefs.presets.main, "__proto__");
  assert.equal(prototypeRefs.presets.task, "constructor");
  const rules = parseModelRules("@smol=quiet,*opus*=quiet", custom);
  assert.equal(scope.presets.main, "quiet");
  assert.deepEqual(
    rules.map((rule) => rule.preset),
    ["quiet", "quiet"],
  );
  assert.equal("error" in parseAgentScope("main=missing", custom), true);
  assert.equal("error" in parseModelRules("opus=missing", custom), true);
  const safe = parseAgentScope("__proto__=raw,constructor=freehand-core");
  assert.equal(safe.presets.__proto__, "raw");
  assert.equal(safe.presets.constructor, "freehand-core");
  assert.equal(Object.getPrototypeOf(safe.presets), Object.prototype);
  assert.equal(Object.prototype.raw, undefined);
  assert.equal(formatAgentScope(safe), "__proto__=raw,constructor=freehand-core");
});

test("role selectors match assigned native roles in configured rule order", () => {
  const custom = parseCustom("quiet=freehand");
  const rules = parseModelRules("@smol=quiet,@task=freehand-core,*opus*=stock", custom);
  assert.equal(matchModelRule(rules, "provider/opus-5.5", ["task", "smol"])?.pattern, "@smol");
  assert.equal(matchModelRule(rules, "provider/opus-5.5", ["task"])?.pattern, "@task");
  assert.equal(matchModelRule(rules, null, ["smol"])?.preset, "quiet");
  assert.equal(matchModelRule(rules, "provider/opus-5.5")?.pattern, "*opus*");
  assert.equal("error" in parseModelRules("@=raw"), true);
  const target = sessionPreset(
    parseAgentScope("main=freehand-core", custom),
    rules,
    { kind: "main" },
    "provider/model",
    ["smol"],
  );
  assert.deepEqual(target, { preset: "quiet", source: "model", rule: "@smol" });
});

test("advisor remains outside all unless explicitly named", () => {
  const advisor = { kind: "sub", name: "advisor" };
  assert.equal(agentInScope(parseAgentScope("all"), advisor), false);
  const scope = parseAgentScope("all,advisor=freehand-core");
  assert.equal(agentInScope(scope, advisor), true);
  assert.deepEqual(sessionPreset(scope, [], advisor, "provider/model"), {
    preset: "freehand-core",
    source: "agent",
    rule: "advisor",
  });
  const fallback = parseAgentScope("all=freehand,advisor");
  assert.equal(agentInScope(fallback, advisor), true);
  assert.deepEqual(sessionPreset(fallback, [], advisor, "provider/model"), {
    preset: "freehand",
    source: "agent",
    rule: "all",
  });
});

test("native validation parses definitions before routed references regardless of key order", () => {
  const accepted = validateNativePreferences({
    agents: "main=quiet",
    models: "@smol=quiet",
    customPresets: "quiet=freehand+compaction:native",
  });
  assert.deepEqual(accepted.ignored, []);
  assert.equal(accepted.preferences.customPresets, "quiet=freehand+compaction:native");
  assert.deepEqual(validateNativePreferences({ agents: "main=quiet" }).ignored, ["agents"]);
  assert.deepEqual(
    validateNativePreferences({ customPresets: "quiet=off", agents: "main=quiet", models: "@smol=quiet" }).ignored,
    ["customPresets", "agents", "models"],
  );
  const candidate = { customPresets: "quiet=freehand" };
  assert.equal(nativeTextError("agents", "main=quiet", candidate), null);
  assert.equal(nativeTextError("models", "@smol=quiet", candidate), null);
  assert.match(nativeTextError("customPresets", "quiet=off"), /base preset/i);
  assert.match(nativeTextError("agents", "main=quiet"), /Unknown preset/);
});

test("specific presets beat saved feature fields while unspecified fields and off kill switch survive", () => {
  const prefs = {
    promptMode: "raw",
    toolProfile: "off",
    compaction: "last-resort",
    editTiming: "cache-aware",
    telemetry: "ui",
    customPresets: "lean=freehand+compaction:native",
  };
  const specific = resolvedPresetPreferences(prefs, { preset: "lean", source: "model", rule: "@smol" });
  assert.equal(specific.preset, "freehand");
  assert.equal(specific.promptMode, undefined);
  assert.equal(specific.compaction, "native");
  assert.equal(specific.editTiming, "cache-aware", "freehand leaves edit timing unset, so the saved field fills it");
  assert.equal(specific.telemetry, undefined);
  assert.equal(specific.toolProfile, "off");
  const selected = resolvePreferences(specific);
  assert.equal(selected.profile, "off");
  assert.equal(selected.promptMode, "descriptive");
  assert.equal(selected.compactionMode, "native");
  assert.equal(selected.editTiming, "cache-aware");

  const balanced = resolvedPresetPreferences(
    {
      promptMode: "raw",
      toolProfile: "off",
      telemetry: "ui",
      editTiming: "cache-aware",
      compactionReserve: 83,
    },
    { preset: "balanced", source: "agent", rule: "main" },
  );
  assert.equal(balanced.promptMode, undefined);
  assert.equal(balanced.telemetry, undefined);
  assert.equal(balanced.editTiming, undefined, "the saved field does not leak into the preset definition");
  assert.equal(resolvePreferences(balanced).editTiming, "cache-aware", "Balanced provides cache-aware timing");
  assert.equal(balanced.compactionReserve, 83, "Balanced leaves this saved setting unspecified");
  assert.equal(balanced.toolProfile, "off");
});

test("an unassigned target runs stock OMP even when feature fields are saved", () => {
  const saved = { promptMode: "raw", editTiming: "cache-aware", toolProfile: "off" };
  const unassigned = sessionPreset(parseAgentScope("main"), [], { kind: "main" }, "provider/model");
  assert.deepEqual(unassigned, { preset: "stock", source: "default" });
  const resolved = resolvedPresetPreferences(saved, unassigned);
  assert.equal(resolved.preset, "stock", "nothing assigns a preset, so the target preset is stock");
  assert.equal(resolved.promptMode, "raw", "saved fields still apply; they never assign a preset");
  assert.equal(resolved.toolProfile, "off");
  assert.equal(resolvePreferences(resolved).profile, "off", "the explicit off kill switch survives stock too");
  assert.equal(
    resolvePreferences({ ...saved, toolProfile: "native" }).profile,
    "context",
    "stock stays Freehand-neutral",
  );

  // A matching Models rule is the only thing that lifts an unassigned target off stock.
  const routed = resolvedPresetPreferences(
    { ...saved, customPresets: "quiet=freehand" },
    sessionPreset(
      parseAgentScope("main"),
      parseModelRules("@smol=quiet", parseCustom("quiet=freehand")),
      { kind: "main" },
      "provider/model",
      ["smol"],
    ),
  );
  assert.equal(routed.preset, "freehand");
});

test("an agent outside the configured scope runs stock rather than its rule preset", () => {
  const target = sessionPreset(parseAgentScope("main=freehand"), [], { kind: "sub", name: "worker" }, "provider/model");
  assert.deepEqual(target, { preset: "stock", source: "scope" });
});

test("routing warnings are advisory and require category inventory evidence", () => {
  const prefs = {
    customPresets: "quiet=freehand",
    agents: "main,task=quiet,tsak",
    models: "@smol=quiet,@unknown=quiet,*opus*=quiet,missing=stock",
  };
  assert.deepEqual(
    routingWarnings(prefs).filter((warning) => !warning.startsWith("Freehand routing:")),
    [],
  );
  const warnings = routingWarnings(prefs, { agents: ["task"], models: ["provider/opus-5.5"], roles: ["smol", "task"] });
  assert.equal(
    warnings.some((warning) => warning.includes("tsak")),
    true,
  );
  assert.equal(
    warnings.some((warning) => warning.includes("missing")),
    true,
  );
  assert.equal(
    warnings.some((warning) => warning.includes("@unknown")),
    true,
  );
  assert.equal(
    warnings.some((warning) => warning.includes("@smol")),
    false,
  );
  assert.equal(routingWarnings({ agents: "advisor=quiet" }, { agents: ["task"] }).length, 0);
});

test("setting writes validate custom references against the confirmed candidate", async () => {
  const calls = [];
  const writer = async (...args) => calls.push(args);
  await assert.rejects(writeNativeSetting("/project", "agents", "main=quiet", writer), /Invalid value/);
  assert.equal(calls.length, 0);
  const candidate = { customPresets: "quiet=freehand" };
  await writeNativeSetting("/project", "agents", "main=quiet", writer, undefined, candidate);
  assert.deepEqual(calls[0], [PLUGIN_NAME, "/project", "agents", "main=quiet"]);
  await writeNativeSetting("/project", "customPresets", "quiet=freehand", writer);
  assert.equal(calls.length, 2);
});

test("glob matching safely rejects oversized input without regex interpretation", () => {
  const rules = [{ pattern: `${"a*".repeat(400)}z`, preset: "raw" }];
  assert.equal(matchModelRule(rules, "a".repeat(900)), undefined);
  assert.equal(matchModelRule([{ pattern: "(", preset: "raw" }], "(")?.preset, "raw");
});

test("routing warnings say when Agents limits Models or a Models rule replaces an Agents preset", () => {
  const scoped = routingWarnings({ models: "*flash*=freehand" });
  assert.equal(scoped.length, 1);
  assert.match(scoped[0], /apply only to agents listed in Agents \(main\)/);
  assert.deepEqual(routingWarnings({ agents: "all", models: "*flash*=freehand" }), []);
  const both = routingWarnings({ agents: "all,main=balanced", models: "*flash*=freehand" });
  assert.equal(both.length, 1);
  assert.match(both[0], /replaces the Agents preset \(main=balanced\)/);
  assert.deepEqual(routingWarnings({ agents: "main=balanced" }), []);
});

test("all active spectrum entries are immutable names usable as bases, plus Full OMP at the end", () => {
  assert.equal(PRESET_SPECTRUM[0], "unchained");
  assert.equal(PRESET_SPECTRUM.at(-1), "stock");
  assert.equal(PRESET_SPECTRUM.length, 13);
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
  assert.equal(new Set(PRESET_SPECTRUM).size, PRESET_SPECTRUM.length);
  for (const base of ACTIVE_PRESET_BASES) {
    assert.ok(PRESETS[base]);
    assert.equal(parseCustom(`mine=${base}`).get("mine").base, base);
    assert.ok("error" in parseCustomPresets(`${base}=freehand`));
  }
});

test("the unchained preset is the lightest built-in: no skills, full transcript, no auto-prune", () => {
  assert.equal(PRESETS.unchained.skillMode, "off");
  assert.equal(PRESETS.unchained.transcriptScope, "full");
  assert.equal(PRESETS.unchained.autoPrune, "off");
});

test("exact configs enforce Model > Role: a model config beats every role, roles resolve in matched order, and nothing merges", () => {
  const prefs = {
    targetConfigs: JSON.stringify({ model: { "test/m": "freehand" }, role: { smol: "balanced", task: "stock" } }),
  };
  // A model config beats every matched role config, whatever order the roles arrive in.
  assert.deepEqual(exactConfigTarget(prefs, "test/m", ["smol", "task"]), {
    preset: "freehand",
    source: "model-config",
    rule: "test/m",
  });
  // Without a model config, the first matched role that has a config wins, in matched order.
  assert.deepEqual(exactConfigTarget(prefs, "other/x", ["task", "smol"]), {
    preset: "stock",
    source: "role-config",
    rule: "task",
  });
  assert.deepEqual(exactConfigTarget(prefs, null, ["smol", "task"]), {
    preset: "balanced",
    source: "role-config",
    rule: "smol",
  });
  // Nothing configured for this model or these roles means inherited routing.
  assert.equal(exactConfigTarget(prefs, "other/x", ["nope"]), undefined);
  assert.equal(exactConfigTarget(prefs, "other/x"), undefined);
});
