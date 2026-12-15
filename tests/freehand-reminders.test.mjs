import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import freehand from "../src/core.ts";
import {
  text,
  result,
  msg,
  usage,
  model,
  temp,
  sample,
  host,
  j,
  silentReply,
  visibleReply,
} from "./helpers/freehand-host.mjs";

test("reminders command toggles a native todo.reminders override", async (t) => {
  const syncs = [];
  const adapter = () => ({
    async sync(_ctx, state) {
      syncs.push(state);
      return { available: true, applied: [], cleared: [] };
    },
    async clear() {
      return [];
    },
    async resolveTranscript() {
      return { path: "unused", location: "temp", address: "unused", root: null };
    },
  });
  const h = await host(t, { config: { agents: "main=balanced" }, nativeAdapter: adapter });
  assert.equal(syncs.at(-1).reminders, "native");
  assert.match(await h.run("reminders off"), /disabled/);
  assert.equal(syncs.at(-1).reminders, "off");
  assert.match(await h.run("status"), /reminders=off/);
  assert.match(await h.run("reminders native"), /left on/);
  assert.equal(syncs.at(-1).reminders, "native");
});

test("reminders: progress delivered passively once per batch, visible text rearms", async (t) => {
  const h = await host(t, {
    ui: true,
    config: {
      customPresets: "fx=guided+telemetry:manual+contextReminders:off+progressSilentTurns:2+progressSilentSeconds:600",
      agents: "main=fx",
    },
  });
  await h.prep();
  h.events.turn_start({ turnIndex: 0 }, h.ctx);
  silentReply(h, "p1");
  assert.equal(await h.toolResult({ toolName: "read" }), undefined, "one silent reply is below the threshold");
  h.events.turn_start({ turnIndex: 1 }, h.ctx);
  silentReply(h, "p2");
  const first = await h.toolResult({ toolName: "read" });
  assert.match(first.additionalContext, /\[Freehand progress\] /);
  assert.match(first.additionalContext, /user's language/);
  assert.equal(
    (await h.toolResult({ toolName: "bash" })).additionalContext,
    first.additionalContext,
    "sibling repeats the identical batch string, one reminder per batch",
  );
  h.events.turn_start({ turnIndex: 2 }, h.ctx);
  visibleReply(h, "v1");
  assert.equal(await h.toolResult({ toolName: "read" }), undefined, "visible text reset the silent streak");
  h.events.turn_start({ turnIndex: 3 }, h.ctx);
  silentReply(h, "p3");
  assert.equal(
    await h.toolResult({ toolName: "read" }),
    undefined,
    "one silent reply after the reset is below the threshold",
  );
  h.events.turn_start({ turnIndex: 4 }, h.ctx);
  silentReply(h, "p4");
  assert.match(
    (await h.toolResult({ toolName: "read" })).additionalContext,
    /\[Freehand progress\] /,
    "re-armed in a later batch",
  );
});

test("reminders: progress by silent seconds with a fake clock", async (t) => {
  const h = await host(t, {
    ui: true,
    config: {
      customPresets: "fx=guided+telemetry:manual+contextReminders:off+progressSilentTurns:99+progressSilentSeconds:60",
      agents: "main=fx",
    },
  });
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    await h.prep();
    h.events.turn_start({ turnIndex: 0 }, h.ctx);
    silentReply(h, "t1");
    assert.equal(await h.toolResult({ toolName: "read" }), undefined, "one silent reply inside the window");
    now += 61_000;
    h.events.turn_start({ turnIndex: 1 }, h.ctx);
    silentReply(h, "t2");
    assert.match(
      (await h.toolResult({ toolName: "read" })).additionalContext,
      /\[Freehand progress\] /,
      "silence elapsed since the first silent reply",
    );
  } finally {
    Date.now = realNow;
  }
});

test("reminders: progress cap holds until visible text", async (t) => {
  const h = await host(t, {
    ui: true,
    config: {
      customPresets: "fx=guided+telemetry:manual+contextReminders:off+progressSilentTurns:1+progressMaxReminders:1",
      agents: "main=fx",
    },
  });
  await h.prep();
  h.events.turn_start({ turnIndex: 0 }, h.ctx);
  silentReply(h, "c1");
  assert.match((await h.toolResult({ toolName: "read" })).additionalContext, /\[Freehand progress\] /);
  h.events.turn_start({ turnIndex: 1 }, h.ctx);
  silentReply(h, "c2");
  assert.equal(await h.toolResult({ toolName: "read" }), undefined, "cap of one consecutive reminder");
  visibleReply(h, "cv");
  silentReply(h, "c3");
  h.events.turn_start({ turnIndex: 2 }, h.ctx);
  assert.match(
    (await h.toolResult({ toolName: "read" })).additionalContext,
    /\[Freehand progress\] /,
    "visible text restored the cap",
  );
});

test("reminders: periodic context counts rounds, nested and self results do not claim", async (t) => {
  const h = await host(t, {
    config: {
      customPresets:
        "fx=guided+telemetry:manual+progressUpdates:off+contextReminders:periodic+contextReminderInterval:2",
      agents: "main=fx",
    },
  });
  await h.prep();
  h.events.turn_start({ turnIndex: 0 }, h.ctx);
  silentReply(h, "r1", 3);
  assert.equal(await h.toolResult({ toolName: "read" }), undefined, "three tools in one round are one round");
  h.events.turn_start({ turnIndex: 1 }, h.ctx);
  silentReply(h, "r2", 1);
  assert.equal(
    await h.events.tool_result({ toolName: "read", parentToolCallId: "parent" }, h.ctx),
    undefined,
    "nested tool result carries nothing",
  );
  assert.equal(
    await h.events.tool_result({ toolName: "freehand_context" }, h.ctx),
    undefined,
    "the context tool result itself carries nothing",
  );
  assert.match((await h.toolResult({ toolName: "read" })).additionalContext, /\[Freehand context\] /);
});

test("reminders: adaptive context dedups with the pulse in the same batch", async (t) => {
  const h = await host(t, { config: { customPresets: "fx=guided+progressUpdates:off", agents: "main=fx" } });
  h.branch.push(
    { id: "r4", type: "message", message: result("big1", "read", "X".repeat(5000)) },
    { id: "r5", type: "message", message: result("big2", "bash", "Y".repeat(4500)) },
  );
  h.observe();
  h.ctx.getContextUsage = () => ({ tokens: 6500, contextWindow: 10000 });
  const p1 = await h.events.tool_result({ toolName: "read" }, h.ctx);
  const p2 = await h.events.tool_result({ toolName: "bash" }, h.ctx);
  assert.match(p1.additionalContext, /\[FH pulse\]/);
  assert.doesNotMatch(p1.additionalContext, /\[Freehand context\]/, "no duplicate cleanup hint in the pulse batch");
  assert.equal(p2.additionalContext, p1.additionalContext);
});

test("reminders: paused edits suppress context reminders until resumed", async (t) => {
  const h = await host(t, {
    config: {
      customPresets:
        "fx=guided+telemetry:manual+progressUpdates:off+contextReminders:periodic+contextReminderInterval:1",
      agents: "main=fx",
    },
  });
  await h.prep();
  h.events.turn_start({ turnIndex: 0 }, h.ctx);
  await h.run("edits pause");
  silentReply(h, "pp1");
  assert.equal(await h.toolResult({ toolName: "read" }), undefined, "no context reminder while paused");
  await h.run("edits resume");
  h.events.turn_start({ turnIndex: 1 }, h.ctx);
  silentReply(h, "pp2");
  assert.match((await h.toolResult({ toolName: "read" })).additionalContext, /\[Freehand context\] /);
});

test("reminders: progress needs the main interactive UI; subagents and stock get none", async (t) => {
  const config = {
    customPresets: "fx=guided+telemetry:manual+contextReminders:off+progressSilentTurns:1",
    agents: "main=fx,task=fx",
  };
  const headless = await host(t, { config });
  await headless.prep();
  headless.events.turn_start({ turnIndex: 0 }, headless.ctx);
  silentReply(headless, "h1");
  assert.equal(
    await headless.toolResult({ toolName: "read" }),
    undefined,
    "headless main receives no progress reminder",
  );
  const sub = await host(t, { ui: true, agent: { kind: "sub", name: "task" }, config });
  await sub.prep();
  sub.events.turn_start({ turnIndex: 0 }, sub.ctx);
  silentReply(sub, "s1");
  assert.equal(
    await sub.toolResult({ toolName: "read" }),
    undefined,
    "a subagent receives no progress reminder even with a UI and progressUpdates on",
  );
  const main = await host(t, { ui: true, config });
  await main.prep();
  main.events.turn_start({ turnIndex: 0 }, main.ctx);
  silentReply(main, "m1");
  assert.match(
    (await main.toolResult({ toolName: "read" })).additionalContext,
    /\[Freehand progress\] /,
    "the main interactive agent still receives progress reminders",
  );
  const stock = await host(t, { config: { agents: "main=stock", progressSilentTurns: 1 } });
  silentReply(stock, "k1");
  assert.equal(await stock.toolResult({ toolName: "read" }), undefined, "stock sessions carry no reminder");
});

test("reminders: doctor exposes effective settings and native overrides win", async (t) => {
  const guided = await host(t, { config: { agents: "main=guided" } });
  const d1 = j(await guided.run("doctor"));
  assert.equal(d1.reminderSettings.progressUpdates, "on");
  assert.equal(d1.reminderSettings.contextReminders, "adaptive");
  const overridden = await host(t, {
    config: {
      customPresets:
        "fx=guided+progressUpdates:off+progressSilentTurns:7+progressSilentSeconds:90+progressMaxReminders:2+contextReminders:periodic+contextReminderInterval:3",
      agents: "main=fx",
    },
  });
  const d2 = j(await overridden.run("doctor"));
  assert.deepEqual(d2.reminderSettings, {
    progressUpdates: "off",
    progressSilentTurns: 7,
    progressSilentSeconds: 90,
    progressMaxReminders: 2,
    contextReminders: "periodic",
    contextReminderInterval: 3,
    contextReminderRepeat: 12,
  });
});

test("reminders: a stock session chosen by session override reports reminders forced off despite a saved preset", async (t) => {
  const h = await host(t, {
    config: { customPresets: "fx=balanced+progressUpdates:on+contextReminders:periodic", agents: "main=fx" },
  });
  await h.run("preset stock");
  const d = j(await h.run("doctor"));
  assert.equal(d.preset, "stock");
  assert.equal(d.reminderSettings.progressUpdates, "off");
  assert.equal(d.reminderSettings.contextReminders, "off");
});

test("reminders: meter and progress combine into one identical string across concurrent results", async (t) => {
  const h = await host(t, {
    ui: true,
    config: {
      customPresets:
        "fx=freehand-core+memoryMode:native+telemetryInterval:3+progressUpdates:on+progressSilentTurns:1+contextReminders:off",
      agents: "main=fx",
    },
  });
  await h.prep();
  h.events.turn_start({ turnIndex: 0 }, h.ctx);
  silentReply(h, "m1");
  const [first, second, third] = await Promise.all([
    h.toolResult({ toolName: "read" }),
    h.toolResult({ toolName: "bash" }),
    h.toolResult({ toolName: "grep" }),
  ]);
  assert.match(first.additionalContext, /\[harness\] turn 1 \| context /);
  assert.match(first.additionalContext, /\[Freehand progress\] /);
  assert.equal(second.additionalContext, first.additionalContext, "concurrent sibling never returns the meter alone");
  assert.equal(third.additionalContext, first.additionalContext);
  assert.equal(first.additionalContext.match(/\[harness\] turn 1/g).length, 1, "meter line not duplicated");
});

test("reminders: auto pulse without candidates is not actionable and the periodic reminder rides with it", async (t) => {
  const h = await host(t, {
    config: {
      customPresets: "fx=balanced+progressUpdates:off+contextReminders:periodic+contextReminderInterval:1",
      agents: "main=fx",
    },
  });
  h.observe();
  await h.prep();
  h.events.turn_start({ turnIndex: 0 }, h.ctx);
  silentReply(h, "pa1");
  const r = await h.toolResult({ toolName: "read" });
  assert.match(r.additionalContext, /\[FH pulse\][^]*Estimates\/partial ledger\./);
  assert.equal(r.additionalContext.match(/\[Freehand context\]/g).length, 1, "periodic reminder present once");
});

test("reminders: stable adaptive pressure sends one reminder per alert and re-arms after it clears", async (t) => {
  const h = await host(t, { config: { customPresets: "fx=guided+cues:off+progressUpdates:off", agents: "main=fx" } });
  // Two candidates of ~5000 tokens each, then a 10k-token tail that is not a candidate:
  // the cleanup pays under pressure but not at a 10-request horizon once pressure clears.
  h.branch.push(
    { id: "r4", type: "message", message: result("big1", "read", "X".repeat(20000)) },
    { id: "r5", type: "message", message: result("big2", "bash", "Y".repeat(20000)) },
    msg("u9", "user", "T".repeat(40000)),
  );
  h.observe();
  await h.prep();
  h.ctx.getContextUsage = () => ({ tokens: 6500, contextWindow: 10000 });
  h.events.turn_start({ turnIndex: 0 }, h.ctx);
  const a = await h.toolResult({ toolName: "read" });
  assert.equal(a.additionalContext.match(/\[Freehand context\]/g).length, 1);
  h.events.turn_start({ turnIndex: 1 }, h.ctx);
  const b = await h.toolResult({ toolName: "bash" });
  assert.doesNotMatch(
    b?.additionalContext ?? "",
    /\[Freehand context\]/,
    "unchanged alert does not repeat the reminder",
  );
  h.ctx.getContextUsage = () => ({ tokens: 1500, contextWindow: 10000 });
  h.events.turn_start({ turnIndex: 2 }, h.ctx);
  assert.doesNotMatch((await h.toolResult({ toolName: "read" }))?.additionalContext ?? "", /\[Freehand context\]/);
  h.ctx.getContextUsage = () => ({ tokens: 6500, contextWindow: 10000 });
  h.events.turn_start({ turnIndex: 3 }, h.ctx);
  assert.equal(
    (await h.toolResult({ toolName: "read" })).additionalContext.match(/\[Freehand context\]/g).length,
    1,
    "re-armed after the alert cleared",
  );
});

test("reminders: paused edits keep progress counting while context stays silent", async (t) => {
  const h = await host(t, {
    ui: true,
    config: {
      customPresets:
        "fx=guided+telemetry:manual+progressUpdates:on+progressSilentTurns:2+contextReminders:periodic+contextReminderInterval:1",
      agents: "main=fx",
    },
  });
  await h.prep();
  h.events.turn_start({ turnIndex: 0 }, h.ctx);
  await h.run("edits pause");
  silentReply(h, "pz1");
  silentReply(h, "pz2");
  const r = await h.toolResult({ toolName: "read" });
  assert.match(r.additionalContext, /\[Freehand progress\] /);
  assert.doesNotMatch(r.additionalContext, /\[Freehand context\]/);
});

test("reminders: adaptive economics reminder waits for a cleanup that pays, then states the measured economics", async (t) => {
  const h = await host(t, {
    config: { customPresets: "fx=guided+telemetry:manual+progressUpdates:off", agents: "main=fx" },
  });
  // ~10k stale tokens, then a 60k-token tail that is not a candidate: at default prices the warm rebuild takes ~70 requests to repay.
  h.branch.push(
    { id: "r4", type: "message", message: result("big1", "read", "X".repeat(40_000)) },
    msg("u9", "user", "T".repeat(240_000)),
  );
  h.observe();
  await h.prep();
  h.ctx.getContextUsage = () => ({ tokens: 100_000, contextWindow: 200_000 });
  assert.equal(
    await h.toolResult({ toolName: "read" }),
    undefined,
    "a ten-request horizon does not justify the rebuild",
  );
  const economics = j(await h.execute({ action: "inspect" })).reclaimable.economics;
  assert.ok(economics.removedTokens >= 8_000);
  assert.ok(
    economics.tailTokens >= 60_000 && economics.tailTokens < 60_100,
    "the tail is every active message after the earliest candidate (here the sample result a), minus candidates",
  );
  assert.equal(economics.priceSource, "default");
  assert.equal(economics.pays, false);
  assert.equal(economics.reason, "not-yet");
  for (let i = 0; i < 90; i++)
    h.branch.push({
      id: `a${i}`,
      type: "message",
      message: { role: "assistant", content: [text("ok")], usage: usage() },
    });
  h.observe();
  const out = await h.toolResult({ toolName: "read" });
  assert.equal(out.additionalContext.match(/\[Freehand context\]/g).length, 1);
  assert.match(
    out.additionalContext,
    /^\[Freehand context\] ≈[\d.]+k tokens of stale output \(\d+% of context\) are re-read on every request at typical cache prices\. Cleanup costs a one-time cache rebuild and pays back after ≈\d+ requests; this session has made ≈90\. Review /,
  );
  assert.match(
    out.additionalContext,
    /(freehand_context\(action="inspect"\)|prior results) and drop or shorten stale results in one batch; keep constraints and evidence\./,
  );
});

test("reminders: a cold cache after a model switch says cleanup needs no rebuild", async (t) => {
  const h = await host(t, {
    config: { customPresets: "fx=guided+telemetry:manual+progressUpdates:off", agents: "main=fx" },
  });
  h.branch.push(
    { id: "r4", type: "message", message: result("big1", "read", "X".repeat(40_000)) },
    msg("u9", "user", "T".repeat(240_000)),
  );
  h.observe();
  await h.prep();
  h.ctx.getContextUsage = () => ({ tokens: 20_000, contextWindow: 200_000 });
  assert.equal(await h.toolResult({ toolName: "read" }), undefined, "warm cache with a long tail stays quiet");
  h.ctx.model = { ...model, id: "other-model" };
  await h.prep();
  const out = await h.toolResult({ toolName: "read" });
  assert.match(out.additionalContext, /Cache is cold now: cleanup needs no rebuild\./);
  assert.equal(out.additionalContext.match(/\[Freehand context\]/g).length, 1);
});

test("reminders: a subagent routed to the worker preset gets adaptive context reminders and accrues tool rounds", async (t) => {
  const h = await host(t, {
    agent: { kind: "sub", name: "task" },
    config: { agents: "main=native,task=worker" },
  });
  // ~10k stale tokens, then a 60k-token tail that is not a candidate: at default prices the warm rebuild takes ~70 requests to repay.
  h.branch.push(
    { id: "r4", type: "message", message: result("big1", "read", "X".repeat(40_000)) },
    msg("u9", "user", "T".repeat(240_000)),
  );
  h.observe();
  await h.prep();
  h.ctx.getContextUsage = () => ({ tokens: 100_000, contextWindow: 200_000 });
  assert.equal(
    await h.toolResult({ toolName: "read" }),
    undefined,
    "a ten-request horizon does not justify the rebuild",
  );
  for (let i = 0; i < 90; i++)
    h.branch.push({
      id: `a${i}`,
      type: "message",
      message: { role: "assistant", content: [text("ok")], usage: usage() },
    });
  h.observe();
  const out = await h.toolResult({ toolName: "read" });
  assert.equal(out.additionalContext.match(/\[Freehand context\]/g).length, 1);
  assert.match(
    out.additionalContext,
    /^\[Freehand context\] ≈[\d.]+k tokens of stale output \(\d+% of context\) are re-read on every request at typical cache prices\. Cleanup costs a one-time cache rebuild and pays back after ≈\d+ requests; this session has made ≈90\. Review /,
  );
  for (let i = 0; i < 16; i++) {
    h.events.turn_start({ turnIndex: i + 1 }, h.ctx);
    silentReply(h, `w${i}`);
  }
  h.events.turn_start({ turnIndex: 17 }, h.ctx);
  const repeated = await h.toolResult({ toolName: "read" });
  assert.equal(
    repeated.additionalContext.match(/\[Freehand context\]/g).length,
    1,
    "sixteen tool rounds from the subagent re-arm the same adaptive alert",
  );
});

test("reminders: CLI invocation syntax follows toolsCommands with discoverable registration", async (t) => {
  const adapter = (toolsCommands) => () => ({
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
      return key === "toolsCommands" ? toolsCommands : null;
    },
  });
  const config = {
    discovery: "discoverable",
    customPresets: "fx=guided+telemetry:manual+progressUpdates:off+contextReminders:periodic+contextReminderInterval:1",
    agents: "main=fx",
  };
  const command = await host(t, { config, nativeAdapter: adapter(true) });
  assert.ok(command.selection.includes("bash"), "bash is active");
  const commandPrompt = (await command.prep(["base"])).systemPrompt.join("\n");
  assert.match(commandPrompt, /freehand_context inspect/);
  assert.doesNotMatch(commandPrompt, /freehand_context\(action="inspect"\)/);
  command.events.turn_start({ turnIndex: 0 }, command.ctx);
  silentReply(command, "inv1");
  const commandReminder = await command.toolResult({ toolName: "read" });
  assert.match(commandReminder.additionalContext, /\[Freehand context\] /);
  assert.match(commandReminder.additionalContext, /review freehand_context inspect/);
  assert.doesNotMatch(commandReminder.additionalContext, /freehand_context\(action="inspect"\)/);

  const tool = await host(t, { config, nativeAdapter: adapter(false) });
  const toolPrompt = (await tool.prep(["base"])).systemPrompt.join("\n");
  assert.match(toolPrompt, /freehand_context\(action="inspect"\)/);
  assert.doesNotMatch(toolPrompt, /freehand_context inspect/);
  tool.events.turn_start({ turnIndex: 0 }, tool.ctx);
  silentReply(tool, "inv2");
  const toolReminder = await tool.toolResult({ toolName: "read" });
  assert.match(toolReminder.additionalContext, /\[Freehand context\] /);
  assert.match(toolReminder.additionalContext, /review freehand_context\(action="inspect"\)/);
  assert.doesNotMatch(toolReminder.additionalContext, /freehand_context inspect/);
});
