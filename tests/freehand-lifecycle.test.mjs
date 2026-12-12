import assert from "node:assert/strict";
import test from "node:test";
import freehand from "../src/core.ts";
import plugin from "../src/index.ts";
import { compatibility } from "../src/compat.ts";
import { stageTranscriptTransaction } from "../src/transcript-journal.ts";
import { BATCH_ENTRY } from "../src/common.ts";
import { readEdits } from "../src/context.ts";
import { statusLine, notifyUI } from "../src/ui.ts";
import { safeText } from "../src/format.ts";
import { text, usage, model, sample, z, host, j, transactionRollbacks } from "./helpers/freehand-host.mjs";

test("headless startup: native selection, no dialogs/widgets, no precompact hook", async (t) => {
  const h = await host(t, { config: { promptMode: "minimal", skillMode: "catalog" } });
  assert(h.selection.includes("freehand_context"));
  assert(h.selection.includes("task"));
  assert.equal(h.events.session_before_compact, undefined);
  assert.equal(h.status.length, 0);
  await h.run("");
  assert.equal(h.dialogs.length, 0);
  assert.equal(h.widgets.length, 0);
  assert.match(h.notifications.at(-1).x, /^Freehand 0\.40\.1:/);
});

test("subagent cannot initialize or invoke Freehand", async (t) => {
  const h = await host(t, { defer: true });
  await h.events.session_start({}, { ...h.ctx, agent: { kind: "sub" } });
  assert(!h.tools.freehand_context);
  await h.events.session_start({}, h.ctx);
  assert.match(await h.execute({ action: "help" }, { ...h.ctx, agent: { kind: "sub" } }), /disabled/);
});

test("UI status deduplicates, clears on shutdown, no duplicate resource scans", async (t) => {
  const h = await host(t, { ui: true, config: { promptMode: "minimal", skillMode: "catalog" } });
  assert.equal(h.status.length, 1);
  await h.turn();
  await h.turn();
  assert.equal(h.status.length, 1);
  assert.equal(h.ledgerReads, 0);
  await h.run("statusbar off");
  assert.equal(h.status.at(-1).v, undefined);
  await h.events.session_shutdown({}, h.ctx);
  assert.equal(h.status.at(-1).v, undefined);
});

test("statusbar sanitizes control characters and user-specific model grant", () => {
  assert.equal(safeText("\x1b[1mfoo\x07"), "[1mfoo");
  assert.equal(
    statusLine({ profile: "context", promptMode: "minimal", effortGrant: { modelKey: "a/b", ceiling: "max" } }, "c/d"),
    "FH: minimal",
  );
});

test("plugin entrypoint src/index.ts wires native settings mode", async (t) => {
  const events = {},
    tools = {},
    commands = {};
  let active = ["read", "bash"];
  const pi = {
    zod: z,
    on: (n, f) => (events[n] = f),
    registerTool: (d) => (tools[d.name] = d),
    registerCommand: (n, d) => (commands[n] = d),
    getActiveTools: () => active.slice(),
    getAllTools: () => active.map((name) => ({ name })),
    setActiveTools: async (a) => {
      active = a.slice();
    },
    getThinkingLevel: () => "high",
    setThinkingLevel: () => {},
    appendEntry: async () => {},
  };
  plugin(pi);
  assert.equal(typeof events.session_start, "function");
  assert.equal(typeof commands.freehand?.handler, "function");
});

test("headless RPC safety without ctx.ui or waitForIdle and Tern agent_view_changed", async (t) => {
  const h = await host(t, { ui: true });
  const cap = compatibility(h.pi, h.ctx);
  assert.equal(cap.notify, true);
  assert.equal(cap.waitForIdle, true);
  assert.equal(cap.agentViewEvents, true);
  h.events.agent_view_changed({ agentId: "sub-1" }, h.ctx);
  assert.equal(h.status.at(-1).v, undefined);
  h.events.agent_view_changed({}, h.ctx);
  assert.match(h.status.at(-1).v, /^FH:/);
  const bareCtx = { ...h.ctx, hasUI: false, ui: undefined, waitForIdle: undefined };
  assert.doesNotThrow(() => notifyUI(bareCtx, "ok", "info"));
  await assert.doesNotReject(async () => {
    await h.commands.freehand.handler("status", bareCtx);
    await h.commands.freehand.handler("telemetry adaptive", bareCtx);
    await h.commands.freehand.handler("perf", bareCtx);
    await h.events.turn_end({ message: { role: "assistant", usage: usage() } }, bareCtx);
  });
});

test("resume reports an unproven transaction for review and never rolls it back automatically", async (t) => {
  const h = await host(t, { defer: true, ui: true });
  const tx = stageTranscriptTransaction(h.ctx.sessionManager.getSessionId(), {
    journal: [{ entryType: BATCH_ENTRY, payload: { edits: [{ id: "a", replacement: "short" }] } }],
    revert: [{ entryType: BATCH_ENTRY, payload: { edits: [{ id: "a", replacement: null }] } }],
  });
  h.branch.push({ type: "custom", customType: tx.entry.entryType, data: tx.entry.payload });
  await h.events.session_start({}, h.ctx);
  assert.equal(transactionRollbacks(h).length, 0);
  assert(
    h.notifications.some(({ x }) => /persisted but unproven/.test(x)),
    "the user is told to review",
  );
  assert.equal(readEdits(h.branch).get("a"), "short", "the unproven edit remains in place");
});

test("completion check is off by default, confirmed by exact argv, delegated on stop, and cleared", async (t) => {
  const h = await host(t, { ui: true, config: { preset: "balanced" } });
  assert.equal(j(await h.run("completion")).enabled, false);
  const calls = [];
  h.pi.exec = async (command, args, options) => {
    calls.push({ command, args, options });
    return { stdout: "ok", stderr: "", code: 0, killed: false };
  };
  h.confirmQueue.push(true);
  assert.match(await h.run('completion set ["node","-v"]'), /enabled for this session only/);
  const dialog = h.dialogs.find((item) => item.title === "Enable completion check");
  assert.match(dialog.message, /"node","-v"/);
  const signal = new AbortController().signal;
  const last = { role: "assistant", content: [text("done")], stopReason: "stop", timestamp: 2 };
  const stop = {
    messages: [{ role: "user", content: [text("go")], timestamp: 1 }, last],
    last_assistant_message: last,
    signal,
  };
  assert.equal(await h.events.session_stop(stop, h.ctx), undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "node");
  h.events.session_clear({}, h.ctx);
  assert.equal(await h.events.session_stop(stop, h.ctx), undefined);
  assert.equal(calls.length, 1, "session clear removes the check");
  h.confirmQueue.push(true);
  await h.run('completion set ["node","-v"]');
  await h.events.session_shutdown({}, h.ctx);
  assert.equal(await h.events.session_stop(stop, h.ctx), undefined);
  assert.equal(calls.length, 1, "session shutdown removes the check");
  await h.commands.freehand.handler("completion", { ...h.ctx, agent: { kind: "sub" } });
  assert.match(h.notifications.at(-1).x, /main-session only/);
});

test("session_stop without a host exec API reports completion check unsupported", async (t) => {
  const h = await host(t, { ui: true, config: { preset: "balanced" } });
  assert.equal(h.pi.exec, undefined, "host stub exposes no exec API");
  h.confirmQueue.push(true);
  assert.match(await h.run('completion set ["node","-v"]'), /enabled for this session only/);
  const signal = new AbortController().signal;
  const last = { role: "assistant", content: [text("done")], stopReason: "stop", timestamp: 2 };
  const stop = {
    messages: [{ role: "user", content: [text("go")], timestamp: 1 }, last],
    last_assistant_message: last,
    signal,
  };
  assert.equal(await h.events.session_stop(stop, h.ctx), undefined);
  assert.match(h.notifications.at(-1).x, /not supported here: the host exposes no exec API/);
});

test("image attach uses the native composer paste without reading the file", async (t) => {
  const h = await host(t, { ui: true });
  const pasted = [];
  h.ctx.ui.supportsEditor = true;
  h.ctx.ui.pasteToEditor = async (pathValue) => pasted.push(pathValue);
  h.confirmQueue.push(true);
  assert.match(await h.run("image attach ./missing image.png"), /pasted into the native OMP composer/);
  assert.deepEqual(pasted, ["./missing image.png"]);
  h.queue.push("./input.png");
  h.confirmQueue.push(true);
  await h.run("image attach");
  assert.equal(pasted.at(-1), "./input.png");
  h.ctx.ui.supportsEditor = false;
  h.confirmQueue.push(true);
  assert.match(await h.run("image attach ./other.png"), /native image paste|composer attachment/);
  assert.equal(pasted.length, 2);
  h.ctx.ui.supportsEditor = true;
  h.confirmQueue.push(false);
  await h.run("image attach ./cancel.png");
  assert.equal(pasted.length, 2, "a declined confirmation never reaches the composer");
  assert.equal(h.branch.length, sample().length, "no model message or branch change");
});
