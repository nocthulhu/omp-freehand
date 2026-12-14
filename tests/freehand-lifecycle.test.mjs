import assert from "node:assert/strict";
import test from "node:test";
import freehand from "../src/core.ts";
import plugin, { definitionRoles, matchedConfiguredRoles } from "../src/index.ts";
import { compatibility } from "../src/compat.ts";
import { stageTranscriptTransaction } from "../src/transcript-journal.ts";
import { BATCH_ENTRY } from "../src/common.ts";
import { readEdits } from "../src/context.ts";
import { statusLine, notifyUI } from "../src/ui.ts";
import { safeText } from "../src/format.ts";
import {
  text,
  usage,
  model,
  sample,
  msg,
  z,
  host,
  j,
  transactionCommits,
  transactionRollbacks,
} from "./helpers/freehand-host.mjs";

test("headless startup: native selection, no dialogs/widgets, no precompact hook", async (t) => {
  const h = await host(t, {
    config: { customPresets: "mini=native+promptMode:minimal+skillMode:catalog+telemetry:manual", agents: "main=mini" },
  });
  assert(h.selection.includes("freehand_context"));
  assert(h.selection.includes("task"));
  assert.equal(h.events.session_before_compact, undefined);
  assert.equal(h.status.length, 0);
  await h.run("");
  assert.equal(h.dialogs.length, 0);
  assert.equal(h.widgets.length, 0);
  assert.match(h.notifications.at(-1).x, /^Freehand 1\.0\.3:/);
});

test("subagent cannot initialize or invoke Freehand", async (t) => {
  const h = await host(t, { defer: true });
  await h.events.session_start({}, { ...h.ctx, agent: { kind: "sub" } });
  assert(!h.tools.freehand_context);
  await h.events.session_start({}, h.ctx);
  assert.match(await h.execute({ action: "help" }, { ...h.ctx, agent: { kind: "sub" } }), /disabled/);
});

test("UI status deduplicates, clears on shutdown, no duplicate resource scans", async (t) => {
  const h = await host(t, {
    ui: true,
    config: { customPresets: "mini=native+promptMode:minimal+skillMode:catalog+telemetry:manual", agents: "main=mini" },
  });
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

test("an agent's own role config matches whatever model it runs; other roles need their bound model", () => {
  const bound = { "@default": "google/gemini", "@smol": "anthropic/opus", "@task": "openai/gpt" };
  const ctx = (agent, current = "anthropic/opus") => {
    const [provider, id] = current.split("/");
    return {
      cwd: process.cwd(),
      agent,
      model: { provider, id },
      models: {
        resolve: (spec) => {
          const key = bound[spec];
          if (!key) return undefined;
          const [p, i] = key.split("/");
          return { provider: p, id: i };
        },
      },
    };
  };
  const configured = ["task", "smol", "default"];
  // Main session switched to Opus while @default stays bound to Gemini.
  assert.deepEqual(matchedConfiguredRoles(ctx({ kind: "main" }), configured), ["default", "smol"]);
  assert.deepEqual(matchedConfiguredRoles(ctx({ kind: "sub", name: "Task" }), configured), ["task", "smol"]);
  assert.deepEqual(matchedConfiguredRoles(ctx({ kind: "sub", name: "scout" }), configured), ["smol"]);
  assert.deepEqual(matchedConfiguredRoles(ctx(undefined), configured), ["smol"]);
  assert.deepEqual(matchedConfiguredRoles(ctx({ kind: "main" }), ["smol"]), ["smol"]);
  assert.deepEqual(matchedConfiguredRoles(ctx({ kind: "main" }, "other/x"), ["smol"]), []);
  // A scout asks for @smol; on a fallback or explicit model it keeps that role identity.
  assert.deepEqual(
    matchedConfiguredRoles(ctx({ kind: "sub", name: "scout" }, "other/x"), configured, definitionRoles(["@smol"])),
    ["smol"],
  );
  // A task agent spawned on another model is still @task, ahead of roles that merely share its model.
  assert.deepEqual(matchedConfiguredRoles(ctx({ kind: "sub", name: "task" }, "anthropic/opus"), configured), [
    "task",
    "smol",
  ]);
  // Like OMP's resolveExplicitModelRole: the first role alias wins.
  assert.deepEqual(definitionRoles(["openai/gpt", "@Smol:high", "@slow"]), ["smol"]);
  assert.deepEqual(definitionRoles("provider/x, pi/slow:xhigh"), ["slow"]);
  assert.deepEqual(definitionRoles(["*:high"]), ["default"]);
  assert.deepEqual(definitionRoles("@task, provider/x"), ["task"]);
  assert.deepEqual(definitionRoles(["openai/gpt-5:high"]), []);
  assert.deepEqual(definitionRoles(undefined), []);
  // The role OMP recorded at spawn leads; fallback, temporary and internal retry roles never replace it.
  const recorded = (agent, entries, current = "other/x") => ({
    ...ctx(agent, current),
    sessionManager: { getBranch: () => entries },
  });
  const spawnedSlow = [
    { type: "model_change", model: "openai/gpt", role: "slow" },
    { type: "message" },
    { type: "model_change", model: "other/x", role: "fallback" },
    { type: "model_change", model: "other/x", role: "temporary" },
    { type: "model_change", model: "other/x", role: "subagent:abc" },
  ];
  assert.deepEqual(
    matchedConfiguredRoles(recorded({ kind: "sub", name: "scout" }, spawnedSlow), ["smol", "slow"], ["smol"]),
    ["slow", "smol"],
  );
  assert.deepEqual(matchedConfiguredRoles(recorded({ kind: "sub", name: "scout" }, []), ["smol", "slow"], ["smol"]), [
    "smol",
  ]);
  // /tan clones (OMP names them "sub") continue the main conversation: they take the default role.
  assert.deepEqual(matchedConfiguredRoles(recorded({ kind: "sub", name: "sub" }, spawnedSlow), ["default", "slow"]), [
    "default",
  ]);
  // A sub-agent whose definition happens to be called "tan" is an ordinary sub-agent.
  assert.deepEqual(matchedConfiguredRoles(recorded({ kind: "sub", name: "tan" }, []), ["default", "tan"]), ["tan"]);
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
  const h = await host(t, { ui: true, config: { agents: "main=balanced" } });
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
  const h = await host(t, { ui: true, config: { agents: "main=balanced" } });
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

test("session_switch to an unseen destination starts routed Freehand (/new) with the full tool baseline", async (t) => {
  const h = await host(t, { defer: true, config: { agents: "main=lite" } });
  const first = h.ctx.sessionManager.getSessionId();
  let current = first;
  h.ctx.sessionManager.getSessionId = () => current;
  await h.events.session_start({}, h.ctx);
  assert.ok(
    h.selection.includes("freehand_context") && !h.selection.includes("edit"),
    "hybrid preset trims edit first",
  );
  const reads = h.settingsReads;
  h.setConfig({ agents: "main=native" });
  current = "fh-new-explicit";
  // OMP emits session_switch for /new with the destination already current
  // and no following session_start; the destination must still start Freehand.
  await h.events.session_switch({ type: "session_switch", reason: "new", previousSessionFile: undefined }, h.ctx);
  assert.ok(h.settingsReads > reads, "destination was initialized from settings");
  assert.deepEqual(h.selection, [
    "bash",
    "read",
    "grep",
    "task",
    "context_notes",
    "new_context",
    "recall",
    "edit",
    "write",
    "freehand_context",
  ]);
  assert.match(await h.run("status"), /preset=native/);
  assert.doesNotMatch(await h.execute({ action: "help" }), /disabled/);
  // Switching back to the seen first session clears transient state only:
  // no re-initialization and no tool reselection.
  const readsSeen = h.settingsReads,
    setsSeen = h.sets;
  current = first;
  await h.events.session_switch({ type: "session_switch", reason: "resume", previousSessionFile: undefined }, h.ctx);
  assert.equal(h.settingsReads, readsSeen);
  assert.equal(h.sets, setsSeen);
  assert.doesNotMatch(await h.execute({ action: "help" }), /disabled/);
});

test("session_switch to an unseen stock destination restores the native selection and stays isolated", async (t) => {
  const h = await host(t, { defer: true, config: { agents: "main=lite" } });
  const first = h.ctx.sessionManager.getSessionId();
  let current = first;
  h.ctx.sessionManager.getSessionId = () => current;
  await h.events.session_start({}, h.ctx);
  assert.ok(!h.selection.includes("edit"), "hybrid preset trims edit first");
  h.setConfig({});
  current = "fh-new-stock";
  const notes = h.notifications.length;
  await h.events.session_switch({ type: "session_switch", reason: "new", previousSessionFile: undefined }, h.ctx);
  assert.deepEqual(h.selection, [
    "bash",
    "read",
    "grep",
    "task",
    "context_notes",
    "new_context",
    "recall",
    "edit",
    "write",
  ]);
  assert.match(await h.execute({ action: "help" }), /disabled/);
  assert.ok(
    !h.notifications.slice(notes).some(({ x }) => /^Freehand 1\.0\.\d+:/.test(x)),
    "no Freehand startup in a stock session",
  );
  current = first;
  await h.events.session_switch({ type: "session_switch", reason: "resume", previousSessionFile: undefined }, h.ctx);
  assert.doesNotMatch(await h.execute({ action: "help" }), /disabled/);
});

test("transcript editor after session_compact exposes only still-live results, not the stale pre-compaction snapshot", async (t) => {
  // Tool-only access: the in-memory document is built from the raw snapshot
  // the last context hook captured, with no transcript file in between.
  const h = await host(t, { ui: true });
  assert.match(await h.run("access tool"), /tool only/);
  await h.observe();
  // OMP appends the compaction entry (keeping entries from a2 onward) and a
  // following message, then emits session_compact — all before the next
  // context hook can refresh the captured snapshot.
  const compactionEntry = {
    id: "cmp1",
    type: "compaction",
    timestamp: "2026-01-01T00:00:00.000Z",
    summary: "compacted summary",
    tokensBefore: 4321,
    firstKeptEntryId: "a2",
  };
  h.branch.push(compactionEntry, msg("u3", "user", "after compaction"));
  await h.events.session_compact({ type: "session_compact", compactionEntry }, h.ctx);
  let prefill = "";
  h.ctx.ui.editor = async (_title, text) => {
    prefill = text;
    return undefined;
  };
  assert.match(await h.run("transcript edit"), /cancelled/);
  const exposed = j(prefill);
  assert.ok(
    exposed.entries.some((e) => e.id === "c"),
    "still-live result c remains in the editor",
  );
  assert.ok(!exposed.entries.some((e) => e.id === "a" || e.id === "b"), "compacted-away results are not exposed");
  assert.equal(transactionCommits(h).length, 0);
  // A still-live result can still be edited as one reversible transaction,
  // measured against the post-compaction context.
  h.ctx.ui.editor = async (_title, text) => {
    prefill = text;
    const doc = j(text);
    doc.entries.find((e) => e.id === "c").text = "short c";
    return JSON.stringify(doc, null, 2);
  };
  h.confirmQueue.push(true);
  assert.match(await h.run("transcript edit"), /applied as one reversible transaction/);
  assert.ok(!j(prefill).entries.some((e) => e.id === "a" || e.id === "b"));
  assert.equal(transactionCommits(h).length, 1);
});
