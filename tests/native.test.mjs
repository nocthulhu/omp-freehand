import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";

import { createNativeAdapter } from "../src/native.ts";

function fakeHost({ values = {} } = {}) {
  const overrides = new Map(Object.entries(values));
  const calls = [];
  const handle = (id) => ({
    id,
    override(_settings, value) {
      calls.push([id, value]);
      if (value === undefined) overrides.delete(id);
      else overrides.set(id, value);
    },
    get() {
      return overrides.get(id);
    },
    provenance() {
      return overrides.has(id) ? "runtime" : "global";
    },
  });
  const handles = {
    findScopedSettings: () => ({ getProvenance: () => undefined }),
    compactionThresholdPercent: handle("compaction.thresholdPercent"),
    compactionIdleEnabled: handle("compaction.idleEnabled"),
    compactionThresholdTokens: handle("compaction.thresholdTokens"),
    compactionModelThresholdsEnabled: handle("compaction.modelThresholdsEnabled"),
    compactionModelThresholds: handle("compaction.modelThresholds"),
    compactionSupersedeReads: handle("compaction.supersedeReads"),
    compactionDropUseless: handle("compaction.dropUseless"),
    ttsrEnabled: handle("ttsr.enabled"),
    intentTracing: handle("tools.intentTracing"),
    outputMaxColumns: handle("tools.outputMaxColumns"),
    shellMinimizerEnabled: handle("shellMinimizer.enabled"),
    todoMidRunNudges: handle("todo.midRunNudges"),
    cacheWarmingStrategy: handle("providers.cacheWarmingStrategy"),
    skillful: handle("skillful"),
    todoReminders: handle("todo.reminders"),
    systemPromptTemplates: handle("systemPromptTemplates"),
    compactionExperimentalContextManagement: handle("compaction.experimentalContextManagement"),
    mcpEvalNamespaces: handle("mcp.evalNamespaces"),
    providersAnthropicCacheKeepalive: handle("providers.anthropic.cacheKeepalive"),
    providersCacheRetention: handle("providers.cacheRetention"),
    providersCacheWarming: handle("providers.cacheWarming"),
    providerAppendOnlyContext: handle("provider.appendOnlyContext"),
    toolsCommands: handle("tools.commands"),
    snapcompactToolResults: handle("snapcompact.toolResults"),
    bashInterceptorEnabled: handle("bashInterceptor.enabled"),
    toolInterceptorEnabled: handle("toolInterceptor.enabled"),
  };
  return { calls, handles, get: (id) => overrides.get(id) };
}

// Mirrors OMP's overlay reads: a child scope falls through to its parent, and
// writes stay in the layer they were made on. Used for isolation tests.
function scopedHost() {
  const layers = new WeakMap();
  const layerOf = (settings) => {
    let map = layers.get(settings);
    if (!map) {
      map = new Map();
      layers.set(settings, map);
    }
    return map;
  };
  const root = { getProvenance: () => undefined };
  const child = { overlayParent: () => root, getProvenance: () => undefined };
  const isRecord = (value) => !!value && typeof value === "object" && !Array.isArray(value);
  const effective = (settings, id) => {
    const stack = [];
    let current = settings;
    while (current) {
      const map = layers.get(current);
      if (map?.has(id)) stack.unshift(map.get(id));
      current = current.overlayParent?.();
    }
    if (!stack.length) return undefined;
    return stack.reduce((acc, value) => (isRecord(acc) && isRecord(value) ? { ...acc, ...value } : value));
  };
  const calls = [];
  const handle = (id) => ({
    id,
    override(settings, value) {
      calls.push([id, value, settings === child ? "child" : "parent"]);
      const map = layerOf(settings);
      if (value === undefined) map.delete(id);
      else map.set(id, value);
    },
    get(settings) {
      return effective(settings, id);
    },
    provenance(settings) {
      return effective(settings, id) === undefined ? "global" : "runtime";
    },
  });
  const handles = {
    findScopedSettings: (cwd) => (cwd === "/parent" ? root : cwd === "/child" ? child : null),
    compactionThresholdPercent: handle("compaction.thresholdPercent"),
    compactionIdleEnabled: handle("compaction.idleEnabled"),
    compactionThresholdTokens: handle("compaction.thresholdTokens"),
    compactionModelThresholdsEnabled: handle("compaction.modelThresholdsEnabled"),
    compactionModelThresholds: handle("compaction.modelThresholds"),
    compactionSupersedeReads: handle("compaction.supersedeReads"),
    compactionDropUseless: handle("compaction.dropUseless"),
    ttsrEnabled: handle("ttsr.enabled"),
    intentTracing: handle("tools.intentTracing"),
    outputMaxColumns: handle("tools.outputMaxColumns"),
    shellMinimizerEnabled: handle("shellMinimizer.enabled"),
    todoMidRunNudges: handle("todo.midRunNudges"),
    cacheWarmingStrategy: handle("providers.cacheWarmingStrategy"),
    skillful: handle("skillful"),
    todoReminders: handle("todo.reminders"),
    systemPromptTemplates: handle("systemPromptTemplates"),
  };
  return {
    root,
    child,
    handles,
    calls,
    seed: (settings, id, value) => layerOf(settings).set(id, value),
    own: (settings, id) => layers.get(settings)?.get(id),
    effective,
  };
}

const ctx = { cwd: "/tmp/fh-native", sessionManager: { getSessionId: () => "session-1" } };
const state = (patch = {}) => ({
  profile: "context",
  compactionMode: "native",
  compactionReserve: 95,
  reminders: "native",
  ...patch,
});
const freehand = (patch = {}) =>
  state({ ttsr: "off", intentTracing: "off", bashOutput: "raw", autoPrune: "off", reminders: "off", ...patch });

test("last-resort maps to thresholdPercent, idle off, cache keepalive, and neutralizes outranking limits", async () => {
  const host = fakeHost({
    values: { "compaction.thresholdTokens": 250000, "compaction.modelThresholds": { "test/*": 80 } },
  });
  host.handles.compactionModelThresholdsEnabled.get = () => true;
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  const report = await adapter.sync(ctx, freehand({ compactionMode: "last-resort", compactionReserve: 90 }));
  assert.equal(report.available, true);
  assert.equal(host.get("compaction.thresholdPercent"), 90);
  assert.equal(host.get("compaction.idleEnabled"), false);
  assert.equal(host.get("compaction.thresholdTokens"), -1);
  assert.equal(host.get("compaction.modelThresholdsEnabled"), false);
  assert.equal(host.get("todo.reminders"), false);
  assert.equal(host.get("todo.midRunNudges"), "off");
  assert.equal(host.get("ttsr.enabled"), false);
  assert.equal(host.get("tools.intentTracing"), false);
  assert.equal(host.get("tools.outputMaxColumns"), 0);
  assert.equal(host.get("shellMinimizer.enabled"), false);
  assert.equal(host.get("compaction.supersedeReads"), false);
  assert.equal(host.get("compaction.dropUseless"), false);
  assert.equal(host.get("providers.cacheWarmingStrategy"), "keepalive");
  assert.deepEqual(report.compaction, {
    mode: "last-resort",
    window: null,
    thresholdTokens: null,
    fallback: true,
  });
});

test("repeated last-resort syncs keep neutralized outranking limits until exit", async () => {
  const host = fakeHost({
    values: {
      "compaction.thresholdTokens": 250000,
      "compaction.modelThresholdsEnabled": true,
      "compaction.modelThresholds": { "test/*": 80 },
    },
  });
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  for (let i = 0; i < 3; i++) {
    await adapter.sync(ctx, freehand({ compactionMode: "last-resort", compactionReserve: 90 }));
    assert.equal(host.get("compaction.thresholdPercent"), 90, `sync ${i + 1} reserve`);
    assert.equal(host.get("compaction.thresholdTokens"), -1, `sync ${i + 1} fixed tokens stay neutralized`);
    assert.equal(
      host.get("compaction.modelThresholdsEnabled"),
      false,
      `sync ${i + 1} per-model thresholds stay disabled`,
    );
  }
  const cleared = await adapter.clear(ctx);
  assert(cleared.includes("compaction.thresholdTokens"));
  assert(cleared.includes("compaction.modelThresholdsEnabled"));
  assert(cleared.includes("compaction.thresholdPercent"));
  assert.equal(host.get("compaction.thresholdTokens"), 250000);
  assert.equal(host.get("compaction.modelThresholdsEnabled"), true);
  assert.equal(host.get("compaction.thresholdPercent"), undefined);
});

test("repeated freehand syncs are stable across known-window and fallback modes and restore on exit", async () => {
  const host = fakeHost({
    values: {
      "compaction.thresholdTokens": 250000,
      "compaction.modelThresholdsEnabled": true,
      "compaction.modelThresholds": { "test/*": 80 },
    },
  });
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  const knownCtx = { ...ctx, model: { contextWindow: 200000 } };
  for (let i = 0; i < 2; i++) {
    await adapter.sync(knownCtx, state({ compactionMode: "freehand" }));
    assert.equal(host.get("compaction.thresholdTokens"), 183616, `known sync ${i + 1} fixed tokens`);
    assert.equal(host.get("compaction.modelThresholdsEnabled"), false, `known sync ${i + 1} per-model disabled`);
  }
  for (let i = 0; i < 2; i++) {
    const report = await adapter.sync(ctx, state({ compactionMode: "freehand", compactionReserve: 88 }));
    assert.equal(report.compaction.fallback, true);
    assert.equal(host.get("compaction.thresholdPercent"), 88, `fallback sync ${i + 1} reserve`);
    assert.equal(host.get("compaction.thresholdTokens"), -1, `fallback sync ${i + 1} fixed tokens neutralized`);
    assert.equal(host.get("compaction.modelThresholdsEnabled"), false, `fallback sync ${i + 1} per-model disabled`);
  }
  const report = await adapter.sync(ctx, state());
  assert(report.cleared.includes("compaction.thresholdTokens"));
  assert(report.cleared.includes("compaction.modelThresholdsEnabled"));
  assert.equal(host.get("compaction.thresholdTokens"), 250000);
  assert.equal(host.get("compaction.modelThresholdsEnabled"), true);
});

test("last-resort sync does not claim unowned neutralized host values", async () => {
  const host = fakeHost({
    values: {
      "compaction.thresholdTokens": -1,
      "compaction.modelThresholdsEnabled": false,
      "compaction.modelThresholds": { "test/*": 80 },
    },
  });
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  for (let i = 0; i < 2; i++) {
    const report = await adapter.sync(ctx, freehand({ compactionMode: "last-resort", compactionReserve: 90 }));
    assert.equal(host.get("compaction.thresholdTokens"), -1);
    assert.equal(host.get("compaction.modelThresholdsEnabled"), false);
    assert(!report.applied.includes("compaction.thresholdTokens"), `sync ${i + 1} must not claim tokens`);
    assert(
      !report.applied.includes("compaction.modelThresholdsEnabled"),
      `sync ${i + 1} must not claim model thresholds`,
    );
  }
  const report = await adapter.sync(ctx, state());
  assert(!report.cleared.includes("compaction.thresholdTokens"));
  assert(!report.cleared.includes("compaction.modelThresholdsEnabled"));
  assert.equal(host.get("compaction.thresholdTokens"), -1);
  assert.equal(host.get("compaction.modelThresholdsEnabled"), false);
  assert.equal(host.get("compaction.thresholdPercent"), undefined);
});

test("native mode applies no overrides and clears ones already set", async () => {
  const host = fakeHost();
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  await adapter.sync(ctx, freehand({ compactionMode: "last-resort" }));
  assert.equal(host.get("compaction.idleEnabled"), false);
  assert.equal(host.get("providers.cacheWarmingStrategy"), "keepalive");
  const report = await adapter.sync(ctx, state());
  assert.deepEqual(
    [...report.cleared].sort(),
    [
      "compaction.dropUseless",
      "compaction.idleEnabled",
      "compaction.supersedeReads",
      "compaction.thresholdPercent",
      "providers.cacheWarmingStrategy",
      "shellMinimizer.enabled",
      "todo.midRunNudges",
      "todo.reminders",
      "tools.intentTracing",
      "tools.outputMaxColumns",
      "ttsr.enabled",
    ].sort(),
  );
  assert.equal(host.get("compaction.idleEnabled"), undefined);
  assert.equal(host.get("providers.cacheWarmingStrategy"), undefined);
});

test("Freehand never overrides the host skillful setting", async () => {
  const host = fakeHost({ values: { skillful: false } });
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  const report = await adapter.sync(ctx, freehand({ compactionMode: "last-resort", compactionReserve: 90 }));
  assert.equal(host.get("skillful"), false, "OMP's skillful setting stays untouched");
  assert(!report.applied.includes("skillful"), "sync does not claim skillful");
  const cleared = await adapter.clear(ctx);
  assert(!cleared.includes("skillful"), "clear does not touch skillful");
  assert.equal(host.get("skillful"), false);
});

test("a prior runtime override is restored on clear; a lower layer is revealed", async () => {
  const host = fakeHost({ values: { "compaction.thresholdPercent": 42, "providers.cacheWarmingStrategy": "auto" } });
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  await adapter.sync(ctx, state({ compactionMode: "last-resort", compactionReserve: 90 }));
  assert.equal(host.get("compaction.thresholdPercent"), 90);
  assert.equal(host.get("providers.cacheWarmingStrategy"), "keepalive");
  const cleared = await adapter.clear(ctx);
  assert(cleared.includes("compaction.thresholdPercent"));
  assert(cleared.includes("providers.cacheWarmingStrategy"));
  assert.equal(host.get("compaction.thresholdPercent"), 42);
  assert.equal(host.get("providers.cacheWarmingStrategy"), "auto");
  // idleEnabled had no prior runtime override: clearing removes the runtime layer.
  assert.equal(host.get("compaction.idleEnabled"), undefined);
});

test("profile off clears everything; repeated sync updates without recapturing prior values", async () => {
  const host = fakeHost({ values: { "compaction.thresholdPercent": 42 } });
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  await adapter.sync(ctx, state({ compactionMode: "last-resort", compactionReserve: 90 }));
  await adapter.sync(ctx, state({ compactionMode: "last-resort", compactionReserve: 80 }));
  assert.equal(host.get("compaction.thresholdPercent"), 80);
  await adapter.sync(ctx, state());
  assert.equal(host.get("compaction.thresholdPercent"), 42);
  await adapter.sync(ctx, state({ compactionMode: "last-resort", compactionReserve: 70 }));
  await adapter.sync(ctx, state({ profile: "off" }));
  assert.equal(host.get("compaction.thresholdPercent"), 42);
});

test("missing host modules fail closed without throwing", async () => {
  const adapter = createNativeAdapter({
    loadHost: async () => {
      throw new Error("no host");
    },
  });
  const report = await adapter.sync(ctx, state({ compactionMode: "last-resort" }));
  assert.equal(report.available, false);
  assert.match(report.reason, /no host/);
  assert.deepEqual(report.applied, []);
  assert.deepEqual(await adapter.clear(ctx), []);
});

test("freehand compaction uses window-16384 and recomputes on model change", async () => {
  const host = fakeHost({ values: { "providers.cacheWarmingStrategy": "auto" } });
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  const first = await adapter.sync({ ...ctx, model: { contextWindow: 200000 } }, state({ compactionMode: "freehand" }));
  assert.equal(host.get("compaction.thresholdTokens"), 183616);
  assert.equal(host.get("compaction.idleEnabled"), false);
  assert.equal(host.get("providers.cacheWarmingStrategy"), "keepalive");
  assert.deepEqual(first.compaction, {
    mode: "freehand",
    window: 200000,
    thresholdTokens: 183616,
    fallback: false,
  });

  const second = await adapter.sync(
    { ...ctx, model: { contextWindow: 128000 } },
    state({ compactionMode: "freehand" }),
  );
  assert.equal(host.get("compaction.thresholdTokens"), 111616);
  assert.equal(second.compaction.window, 128000);
  assert.equal(second.compaction.thresholdTokens, 111616);
  assert.equal(second.compaction.fallback, false);
});

test("freehand compaction falls back to getContextBreakdown when model window is unavailable", async () => {
  const host = fakeHost();
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  const report = await adapter.sync(
    { ...ctx, getContextBreakdown: async () => ({ contextWindow: 32000 }) },
    state({ compactionMode: "freehand" }),
  );
  assert.equal(host.get("compaction.thresholdTokens"), 15616);
  assert.equal(report.compaction.window, 32000);
});

test("freehand compaction with an unknown window falls back to last-resort and reports it", async () => {
  const host = fakeHost({ values: { "compaction.thresholdTokens": 250000 } });
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  const report = await adapter.sync(ctx, state({ compactionMode: "freehand", compactionReserve: 88 }));
  assert.equal(host.get("compaction.thresholdPercent"), 88);
  assert.equal(host.get("compaction.thresholdTokens"), -1);
  assert.equal(host.get("compaction.idleEnabled"), false);
  assert.equal(host.get("providers.cacheWarmingStrategy"), "keepalive");
  assert.equal(report.compaction.fallback, true);
  assert.equal(report.compaction.thresholdTokens, null);
  assert.match(report.reason, /context window unknown/i);
});

test("cache warming is pinned only for last-resort and freehand", async () => {
  const host = fakeHost({ values: { "providers.cacheWarmingStrategy": "auto" } });
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  await adapter.sync(ctx, state({ compactionMode: "native" }));
  assert.equal(host.get("providers.cacheWarmingStrategy"), "auto");
  await adapter.sync(ctx, state({ compactionMode: "last-resort" }));
  assert.equal(host.get("providers.cacheWarmingStrategy"), "keepalive");
  await adapter.sync(ctx, state({ compactionMode: "freehand" }));
  assert.equal(host.get("providers.cacheWarmingStrategy"), "keepalive");
  await adapter.sync(ctx, state({ compactionMode: "native" }));
  assert.equal(host.get("providers.cacheWarmingStrategy"), "auto");
});

test("prompt template merges the current record, follows the model, and restores it", async () => {
  const host = fakeHost({
    values: {
      systemPromptTemplates: {
        "provider/model": "C:/templates/user-model.md",
        "existing/model": "C:/templates/user-existing.md",
      },
    },
  });
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  const report = await adapter.sync(
    ctx,
    state({ promptTemplate: { pattern: "provider/model", path: "C:/templates/freehand.md" } }),
  );
  assert(report.applied.includes("systemPromptTemplates"));
  assert.deepEqual(host.get("systemPromptTemplates"), {
    "provider/model": "C:/templates/freehand.md",
    "existing/model": "C:/templates/user-existing.md",
  });
  await adapter.sync(ctx, state({ promptTemplate: { pattern: "provider/other", path: "C:/templates/freehand.md" } }));
  assert.deepEqual(host.get("systemPromptTemplates"), {
    "provider/model": "C:/templates/user-model.md",
    "existing/model": "C:/templates/user-existing.md",
    "provider/other": "C:/templates/freehand.md",
  });
  const cleared = await adapter.clear(ctx);
  assert(cleared.includes("systemPromptTemplates"));
  assert.deepEqual(host.get("systemPromptTemplates"), {
    "provider/model": "C:/templates/user-model.md",
    "existing/model": "C:/templates/user-existing.md",
  });
});

test("clearing the prompt template through sync restores the prior record", async () => {
  const host = fakeHost({ values: { systemPromptTemplates: { "existing/model": "C:/templates/user.md" } } });
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  await adapter.sync(ctx, state({ promptTemplate: { pattern: "provider/model", path: "C:/templates/freehand.md" } }));
  const report = await adapter.sync(ctx, state());
  assert(report.cleared.includes("systemPromptTemplates"));
  assert.deepEqual(host.get("systemPromptTemplates"), { "existing/model": "C:/templates/user.md" });
});

test("isolation restores every new setting for an out-of-scope subagent", async () => {
  const host = scopedHost();
  host.seed(host.root, "ttsr.enabled", true);
  host.seed(host.root, "tools.intentTracing", true);
  host.seed(host.root, "tools.outputMaxColumns", 768);
  host.seed(host.root, "shellMinimizer.enabled", true);
  host.seed(host.root, "compaction.supersedeReads", true);
  host.seed(host.root, "compaction.dropUseless", true);
  host.seed(host.root, "todo.reminders", true);
  host.seed(host.root, "todo.midRunNudges", "capped");
  host.seed(host.root, "providers.cacheWarmingStrategy", "auto");
  host.seed(host.root, "compaction.thresholdTokens", 250000);
  host.seed(host.root, "compaction.idleEnabled", true);

  const parent = createNativeAdapter({ loadHost: async () => host.handles });
  const parentCtx = {
    cwd: "/parent",
    sessionManager: { getSessionId: () => "parent-session" },
    model: { contextWindow: 200000 },
  };
  const report = await parent.sync(parentCtx, freehand({ compactionMode: "freehand" }));
  assert.equal(host.effective(host.root, "ttsr.enabled"), false);
  assert.equal(host.effective(host.root, "compaction.thresholdTokens"), 183616);
  assert.equal(host.effective(host.root, "providers.cacheWarmingStrategy"), "keepalive");
  assert.equal(report.compaction.fallback, false);

  const isolated = createNativeAdapter({ loadHost: async () => host.handles });
  const childCtx = { cwd: "/child", sessionManager: { getSessionId: () => "child-session" } };
  const isolatedReport = await isolated.isolate(childCtx);
  const expected = [
    "compaction.dropUseless",
    "compaction.idleEnabled",
    "compaction.supersedeReads",
    "compaction.thresholdTokens",
    "providers.cacheWarmingStrategy",
    "shellMinimizer.enabled",
    "todo.midRunNudges",
    "todo.reminders",
    "tools.intentTracing",
    "tools.outputMaxColumns",
    "ttsr.enabled",
  ];
  assert.deepEqual([...isolatedReport.restored].sort(), expected.sort());
  assert.equal(host.own(host.child, "ttsr.enabled"), true);
  assert.equal(host.own(host.child, "tools.intentTracing"), true);
  assert.equal(host.own(host.child, "tools.outputMaxColumns"), 768);
  assert.equal(host.own(host.child, "shellMinimizer.enabled"), true);
  assert.equal(host.own(host.child, "compaction.supersedeReads"), true);
  assert.equal(host.own(host.child, "compaction.dropUseless"), true);
  assert.equal(host.own(host.child, "todo.reminders"), true);
  assert.equal(host.own(host.child, "todo.midRunNudges"), "capped");
  assert.equal(host.own(host.child, "providers.cacheWarmingStrategy"), "auto");
  assert.equal(host.own(host.child, "compaction.thresholdTokens"), 250000);
  assert.equal(host.own(host.child, "compaction.idleEnabled"), true);

  const cleared = await isolated.clear(childCtx);
  assert.deepEqual([...cleared].sort(), expected.sort());
  // Clearing the child layer reveals the parent's runtime overrides again.
  assert.equal(host.effective(host.child, "ttsr.enabled"), false);
  assert.equal(host.effective(host.child, "providers.cacheWarmingStrategy"), "keepalive");
});

test("transcript resolution uses the artifacts local root and falls back to temp without one", async () => {
  const host = fakeHost();
  host.handles.resolveLocalRoot = ({ getArtifactsDir }) => `${getArtifactsDir()}/local`;
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  const root = "/artifacts/session/local";
  const native = await adapter.resolveTranscript(
    {
      cwd: "/tmp",
      sessionManager: { getArtifactsDir: () => "/artifacts/session", getSessionId: () => "s" },
    },
    "s",
  );
  assert.deepEqual(native, {
    path: path.join(root, "freehand-transcript.json"),
    location: "native",
    address: "local://freehand-transcript.json",
    root,
  });
  const temp = await adapter.resolveTranscript({ cwd: "/tmp", sessionManager: { getSessionId: () => "s" } }, "s");
  assert.equal(temp.location, "temp");
  assert.match(temp.path, /omp-freehand/);
});

test("ompSetting and ompFlag read boolean settings without mutating them", async () => {
  const host = fakeHost({ values: { "mcp.evalNamespaces": true, "bashInterceptor.enabled": false } });
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  assert.equal(await adapter.ompSetting(ctx, "mcpEvalNamespaces"), true);
  assert.equal(await adapter.ompFlag(ctx, "mcpEvalNamespaces"), true);
  assert.equal(await adapter.ompSetting(ctx, "bashInterceptorEnabled"), false);
  assert.equal(await adapter.ompFlag(ctx, "bashInterceptorEnabled"), false);
  assert.deepEqual(host.calls, [], "reads never override host settings");
});

test("ompSetting reads string enum settings and ompFlag filters non-booleans to null", async () => {
  const host = fakeHost({
    values: {
      "providers.cacheRetention": "session",
      "provider.appendOnlyContext": "auto",
      "tools.commands": { bash: true },
    },
  });
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  assert.equal(await adapter.ompSetting(ctx, "providersCacheRetention"), "session");
  assert.equal(await adapter.ompSetting(ctx, "providerAppendOnlyContext"), "auto");
  assert.deepEqual(await adapter.ompSetting(ctx, "toolsCommands"), { bash: true });
  assert.equal(await adapter.ompFlag(ctx, "providersCacheRetention"), null);
  assert.equal(await adapter.ompFlag(ctx, "providerAppendOnlyContext"), null);
  assert.deepEqual(host.calls, [], "reads never override host settings");
});

test("ompSetting and ompFlag return null for missing or throwing handles", async () => {
  const host = fakeHost({ values: { "providers.cacheRetention": "full" } });
  delete host.handles.mcpEvalNamespaces;
  host.handles.providersCacheRetention.get = () => {
    throw new Error("cannot read setting");
  };
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  assert.equal(await adapter.ompSetting(ctx, "mcpEvalNamespaces"), null);
  assert.equal(await adapter.ompFlag(ctx, "mcpEvalNamespaces"), null);
  assert.equal(await adapter.ompSetting(ctx, "providersCacheRetention"), null);
  assert.equal(await adapter.ompFlag(ctx, "providersCacheRetention"), null);

  const noHost = createNativeAdapter({ loadHost: async () => null });
  assert.equal(await noHost.ompSetting(ctx, "providersCacheWarming"), null);
  assert.equal(await noHost.ompFlag(ctx, "providersCacheWarming"), null);
});

test("sync clears stale override failure reason on a subsequent successful sync", async () => {
  const host = fakeHost();
  let failOnce = true;
  const origOverride = host.handles.ttsrEnabled.override;
  host.handles.ttsrEnabled.override = (settings, value) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("transient override error");
    }
    return origOverride(settings, value);
  };
  const adapter = createNativeAdapter({ loadHost: async () => host.handles });
  const first = await adapter.sync(ctx, { profile: "context", ttsr: "off" });
  assert.match(first.reason ?? "", /transient override error/);
  const second = await adapter.sync(ctx, { profile: "context", ttsr: "off" });
  assert.equal(second.reason, undefined);
  assert.ok(second.applied.includes("ttsr.enabled"));
});
