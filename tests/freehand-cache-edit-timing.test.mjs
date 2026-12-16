import assert from "node:assert/strict";
import test from "node:test";
import { host, msg, result, j } from "./helpers/freehand-host.mjs";

// Mock native adapter exposing the OMP settings that widen the cache window and
// declare append-only context.
const cacheSettingsAdapter = () => ({
  async sync() {
    return { available: true, applied: [], cleared: [] };
  },
  async clear() {
    return [];
  },
  async resolveTranscript() {
    return { path: "unused", location: "temp", address: "unused", root: null };
  },
  async ompSetting(_ctx, key) {
    if (key === "providerAppendOnlyContext") return "on";
    if (key === "providersAnthropicCacheKeepalive") return true;
    return null;
  },
});

const WARM_MS = 5 * 60 * 1000;

// Deterministic clock: cache warmth is judged against Date.now().
function fakeClock(t, start = 1_000_000) {
  let now = start;
  const real = Date.now;
  Date.now = () => now;
  t.after(() => {
    Date.now = real;
  });
  return {
    advance: (ms) => {
      now += ms;
    },
  };
}

const dropped = (out, id) =>
  (out?.messages ?? []).find((m) => m.toolCallId === id)?.content?.[0]?.text?.startsWith(`[FH ${id};`);

// A costly drop: a small stale result followed by a large suffix, so a warm
// cache-aware decision holds it (it would not pay back its cache rebuild).
async function heldHost(t) {
  const h = await host(t, { config: { agents: "main=native", editTiming: "cache-aware" } });
  h.branch.push(msg("u3", "user", "long follow-up " + "Z".repeat(60000)));
  return h;
}

test("cache-aware held edit applies on the first request after cache expiry", async (t) => {
  const clock = fakeClock(t);
  const h = await heldHost(t);
  await h.observe(); // an outbound request stamps the previous-request baseline
  await h.execute({ action: "drop", ids: ["a"] });
  assert.ok(!dropped(await h.observe(), "a"), "held while the cache is warm");
  clock.advance(WARM_MS + 1);
  await h.prep(); // before_agent_start runs before the context hook
  assert.ok(dropped(await h.observe(), "a"), "first outbound request after expiry applies the held drop");
  assert.ok(dropped(await h.observe(), "a"), "the applied edit stays applied");
});

test("cache-aware held edit applies on the first request after a model switch", async (t) => {
  fakeClock(t);
  const h = await heldHost(t);
  await h.observe();
  await h.execute({ action: "drop", ids: ["a"] });
  assert.ok(!dropped(await h.observe(), "a"), "held while the cache is warm on the previous model");
  h.ctx.model = { ...h.ctx.model, id: "other-model" };
  await h.prep(); // before_agent_start must not stamp the new model ahead of context
  assert.ok(dropped(await h.observe(), "a"), "first outbound request on the new model applies the held drop");
});

test("cache-aware held edit stays held across warm repeated turns", async (t) => {
  const clock = fakeClock(t);
  const h = await heldHost(t);
  await h.observe();
  await h.execute({ action: "drop", ids: ["a"] });
  assert.ok(!dropped(await h.observe(), "a"), "held while warm");
  for (let i = 0; i < 2; i++) {
    clock.advance(60_000); // within the warm window of the last outbound request
    await h.prep();
    assert.ok(!dropped(await h.observe(), "a"), "still held on a warm repeated turn");
  }
  clock.advance(WARM_MS + 1);
  await h.prep();
  assert.ok(dropped(await h.observe(), "a"), "applies once the last outbound request is stale");
});

test("a new costly edit after a cold-applied edit is held warm again", async (t) => {
  const clock = fakeClock(t);
  const h = await heldHost(t);
  await h.observe();
  await h.execute({ action: "drop", ids: ["a"] });
  assert.ok(!dropped(await h.observe(), "a"), "held while warm");
  clock.advance(WARM_MS + 1);
  await h.prep();
  assert.ok(dropped(await h.observe(), "a"), "cold request applies the first held drop");
  await h.execute({ action: "drop", ids: ["b"] });
  assert.ok(
    !dropped(await h.observe(), "b"),
    "the cold-applied request re-warms the stamp, so the next costly edit holds",
  );
});

test("cache-aware timing honors append-only and keepalive warmth; a model switch releases the edit and immediate timing applies at once", async (t) => {
  const clock = fakeClock(t);
  const aware = await host(t, {
    defer: true,
    config: { agents: "main=native", editTiming: "cache-aware" },
    nativeAdapter: cacheSettingsAdapter,
  });
  aware.ctx.model = { ...aware.ctx.model, provider: "anthropic", id: "claude-test" };
  await aware.events.session_start({}, aware.ctx);
  aware.branch.push(msg("u3", "user", "long follow-up " + "Z".repeat(60000)));
  await aware.observe();
  await aware.execute({ action: "drop", ids: ["a"] });
  assert.ok(!dropped(await aware.observe(), "a"), "held while warm (append-only context)");
  clock.advance(10 * 60 * 1000);
  await aware.prep();
  assert.ok(
    !dropped(await aware.observe(), "a"),
    "still warm at 10 minutes: keepalive extends the cache window past 5 minutes",
  );
  aware.ctx.model = { ...aware.ctx.model, id: "other-model" };
  await aware.prep();
  assert.ok(dropped(await aware.observe(), "a"), "model switch makes the cache cold and releases the held edit");

  const immediate = await host(t, {
    defer: true,
    config: { agents: "main=native", editTiming: "immediate" },
    nativeAdapter: cacheSettingsAdapter,
  });
  immediate.ctx.model = { ...immediate.ctx.model, provider: "anthropic", id: "claude-test" };
  await immediate.events.session_start({}, immediate.ctx);
  immediate.branch.push(msg("u3", "user", "long follow-up " + "Z".repeat(60000)));
  await immediate.observe();
  await immediate.execute({ action: "drop", ids: ["a"] });
  assert.ok(dropped(await immediate.observe(), "a"), "immediate timing applies the edit at once");
});

const autoAppendOnlyAdapter = () => ({
  async sync() {
    return { available: true, applied: [], cleared: [] };
  },
  async clear() {
    return [];
  },
  async resolveTranscript() {
    return { path: "unused", location: "temp", address: "unused", root: null };
  },
  async ompSetting(_ctx, key) {
    if (key === "providerAppendOnlyContext") return "auto";
    return null;
  },
});

async function payingHost(t, timing) {
  const h = await host(t, { config: { agents: "main=native", editTiming: timing } });
  h.branch.push({
    id: "big",
    type: "message",
    message: result("big", "bash", "P".repeat(100000)),
  });
  h.branch.push(msg("u3", "user", "long follow-up " + "Z".repeat(60000)));
  return h;
}

test("cold-only timing holds a paying warm edit and releases it on a model switch", async (t) => {
  const aware = await payingHost(t, "cache-aware");
  await aware.observe();
  await aware.execute({ action: "drop", ids: ["big"] });
  assert.ok(dropped(await aware.observe(), "big"), "the edit pays back within the horizon under cache-aware timing");

  const coldOnly = await payingHost(t, "cold-only");
  await coldOnly.observe();
  const reply = await coldOnly.execute({ action: "drop", ids: ["big"] });
  assert.match(reply, /cold-only/);
  assert.ok(!dropped(await coldOnly.observe(), "big"), "cold-only holds the paying edit while the cache is warm");
  coldOnly.ctx.model = { ...coldOnly.ctx.model, id: "other-model" };
  assert.ok(dropped(await coldOnly.observe(), "big"), "a model switch makes the cache cold and releases the held edit");
});

test("providerAppendOnlyContext auto matches Anthropic and DeepSeek providers for warm edits", async (t) => {
  const autoHost = async (provider, id) => {
    const h = await host(t, {
      defer: true,
      config: { agents: "main=native", editTiming: "cache-aware" },
      nativeAdapter: autoAppendOnlyAdapter,
    });
    h.ctx.model = { ...h.ctx.model, provider, id };
    await h.events.session_start({}, h.ctx);
    h.branch.push({
      id: "big",
      type: "message",
      message: result("big", "bash", "P".repeat(100000)),
    });
    h.branch.push(msg("u3", "user", "long follow-up " + "Z".repeat(60000)));
    await h.observe();
    await h.execute({ action: "drop", ids: ["big"] });
    return h;
  };

  const anthropic = await autoHost("anthropic", "claude-opus-5-5");
  assert.ok(
    dropped(await anthropic.observe(), "big"),
    "auto does not treat Anthropic as append-only, so the paying warm edit applies",
  );

  const deepseek = await autoHost("deepseek", "deepseek-v4.1");
  assert.ok(
    !dropped(await deepseek.observe(), "big"),
    "auto treats DeepSeek as append-only and holds the paying warm edit",
  );
  deepseek.ctx.model = { ...deepseek.ctx.model, id: "other-model" };
  assert.ok(dropped(await deepseek.observe(), "big"), "cold cache releases the append-only held edit");
});

test("meter preset observes cold cache on the model-switch turn, then a warm same-model request reports non-cold economics", async (t) => {
  const h = await host(t, { config: { agents: "main=freehand-omp" } });
  h.branch.push({ id: "r-big", type: "message", message: result("big", "read", "X".repeat(40_000)) });
  h.ctx.model = { ...h.ctx.model, id: "other-model" };
  await h.prep();
  await h.observe();
  const cold = j(await h.execute({ action: "inspect" })).reclaimable.economics;
  assert.equal(cold.cold, true);
  assert.equal(cold.reason, "cold-cache");
  const first = await h.toolResult();
  assert.match(first.additionalContext, /Cache is cold now/);
  await h.turn();
  await h.prep();
  await h.observe();
  const warm = j(await h.execute({ action: "inspect" })).reclaimable.economics;
  assert.equal(warm.cold, false);
  assert.notEqual(warm.reason, "cold-cache");
});

test("adaptive telemetry clears a pending cold cache when the switch turn has no cleanup alert", async (t) => {
  const h = await host(t, {
    config: { customPresets: "fx=native+contextReminders:off+telemetry:adaptive", agents: "main=fx" },
  });
  h.ctx.model = { ...h.ctx.model, id: "other-model" };
  await h.prep();
  await h.observe();
  const first = await h.toolResult({ toolName: "read" });
  assert.equal(first, undefined, "under 8k reclaimable does not alert on the switch turn");
  await h.turn();
  h.branch.push({ id: "r-big", type: "message", message: result("big", "read", "X".repeat(40_000)) });
  await h.prep();
  await h.observe();
  const later = j(await h.execute({ action: "inspect" })).reclaimable.economics;
  assert.equal(later.cold, false);
  assert.notEqual(later.reason, "cold-cache");
});

test("cache-aware edit timing holds restore/reset while the cache is warm and applies once cold", async (t) => {
  const h = await host(t, {
    config: { customPresets: "fx=native+editTiming:cache-aware", agents: "main=fx" },
  });
  h.branch.push({ id: "r-big", type: "message", message: result("big", "read", "X".repeat(40_000)) });
  // First request is cold: drop applies immediately.
  await h.prep();
  await h.observe();
  assert.match(await h.execute({ action: "drop", id: "big" }), /Saved/);
  const droppedView = await h.observe();
  assert.equal(dropped(droppedView, "big"), true);
  await h.turn();
  // Now the cache is warm; restoring must be held instead of breaking the warm cache.
  assert.match(await h.execute({ action: "restore", id: "big" }), /Cleared/);
  const warmRestore = await h.observe();
  assert.equal(dropped(warmRestore, "big"), true, "restore is held while cache is warm");
  // Switch model so the cache becomes cold; restore now reaches the model.
  h.ctx.model = { ...h.ctx.model, id: "other-model" };
  await h.prep();
  const coldRestore = await h.observe();
  assert.equal(Boolean(dropped(coldRestore, "big")), false, "restore reaches model once cache is cold");
});
