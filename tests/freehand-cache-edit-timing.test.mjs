import assert from "node:assert/strict";
import test from "node:test";
import { host, msg } from "./helpers/freehand-host.mjs";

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
