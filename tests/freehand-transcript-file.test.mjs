import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import freehand from "../src/core.ts";
import { BATCH_ENTRY } from "../src/common.ts";
import { readEdits } from "../src/context.ts";
import {
  text,
  result,
  msg,
  usage,
  model,
  z,
  host,
  j,
  transactionEntries,
  transactionCommits,
  transactionRollbacks,
} from "./helpers/freehand-host.mjs";

test("transcript file: shorten and group omission are adopted, journaled and projected", async (t) => {
  const h = await host(t, { config: { agents: "main=freehand" } });
  await h.prep();
  const status = JSON.parse(await h.run("transcript"));
  assert(status.path && fs.existsSync(status.path));
  const doc = JSON.parse(fs.readFileSync(status.path, "utf8"));
  const a = doc.entries.find((e) => e.id === "a");
  a.text = "summary of A";
  const cGroup = doc.entries.find((e) => e.id === "c").group;
  doc.entries = doc.entries.filter((e) => e.group !== cGroup);
  fs.writeFileSync(status.path, JSON.stringify(doc));
  await h.turn();
  const msgs = h.observe().messages;
  const ra = msgs.find((m) => m.toolCallId === "a");
  assert.match(ra.content[0].text, /summary of A/);
  assert(!msgs.some((m) => m.toolCallId === "c"));
  assert(!msgs.some((m) => m.role === "assistant" && m.content.some((b) => b.type === "toolCall" && b.id === "c")));
  assert(msgs.some((m) => m.toolCallId === "b"));
  const again = JSON.parse(fs.readFileSync(status.path, "utf8"));
  assert(!again.entries.some((e) => e.id === "c"));
});

test("transcript file: invalid edit is rejected whole and reported by the meter", async (t) => {
  const h = await host(t, { config: { agents: "main=freehand" } });
  await h.prep();
  const { path: p } = JSON.parse(await h.run("transcript"));
  const doc = JSON.parse(fs.readFileSync(p, "utf8"));
  doc.entries.find((e) => e.id === "a").id = "fabricated";
  fs.writeFileSync(p, JSON.stringify(doc));
  const before = h.branch.length;
  h.events.turn_start({ turnIndex: 9 }, h.ctx);
  const r = await h.toolResult({ toolName: "write" });
  assert.ok(r && /^\[harness\] .*transcript edit rejected/.test(r.additionalContext));
  assert.equal(h.branch.length, before);
  await h.events.turn_end(
    {
      turnIndex: 9,
      message: { role: "assistant", usage: usage() },
      toolResults: [h.branch.find((e) => e.id === "r3").message],
    },
    h.ctx,
  );
  assert.equal(h.branch.length, before);
  assert.equal(
    JSON.parse(fs.readFileSync(p, "utf8")).entries.find((e) => e.id === "fabricated"),
    undefined,
  );
});

test("transcript location: a native adapter root is named as local:// and persists across shutdown", async (t) => {
  const calls = [];
  const adapter = () => ({
    async sync() {
      return { available: true, applied: [], cleared: [] };
    },
    async clear() {
      calls.push("clear");
      return [];
    },
    async resolveTranscript(ctx) {
      const file = path.join(ctx.cwd, "native-local", "freehand-transcript.json");
      return { path: file, location: "native", address: "local://freehand-transcript.json", root: path.dirname(file) };
    },
  });
  const h = await host(t, {
    config: { agents: "main=freehand-core", memoryMode: "native" },
    nativeAdapter: adapter,
  });
  const stock = "You are omp's trusted coding assistant.\n\n\u2042 Runtime\nruntime\n\n\u2042 Tool Policy\npolicy";
  const prompt = await h.prep([stock]);
  const status = JSON.parse(await h.run("transcript"));
  assert.equal(status.location, "native");
  assert.equal(status.address, "local://freehand-transcript.json");
  assert.ok(fs.existsSync(status.path));
  assert(prompt.systemPrompt.some((block) => String(block).includes("local://freehand-transcript.json")));
  await h.events.session_shutdown({}, h.ctx);
  assert.ok(fs.existsSync(status.path), "native transcript persists across shutdown");
  assert(calls.includes("clear"));
});

test("transcript file: a rejection-like provider error reverts the adoption exactly", async (t) => {
  const h = await host(t, { config: { agents: "main=freehand" } });
  await h.prep();
  const { path: p } = JSON.parse(await h.run("transcript"));
  const doc = JSON.parse(fs.readFileSync(p, "utf8"));
  const target = doc.entries.find((e) => e.id === "a");
  const original = target.text;
  target.text = "summary of A";
  fs.writeFileSync(p, JSON.stringify(doc));
  await h.prep();
  assert.equal(transactionCommits(h).length, 1, "adoption journaled");
  assert.match(JSON.parse(fs.readFileSync(p, "utf8")).entries.find((e) => e.id === "a").text, /summary of A/);
  await h.events.turn_end(
    {
      turnIndex: 10,
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "400 Bad Request: invalid request: messages with role tool must be followed by tool_calls",
        usage: usage(),
      },
      toolResults: [],
    },
    h.ctx,
  );
  const rollbacks = transactionRollbacks(h);
  assert.equal(rollbacks.length, 1, "one exact inverse");
  assert.deepEqual(rollbacks[0].data.revert, [
    { entryType: BATCH_ENTRY, payload: { edits: [{ id: "a", replacement: null }] } },
  ]);
  assert.equal(
    JSON.parse(fs.readFileSync(p, "utf8")).entries.find((e) => e.id === "a").text,
    original,
    "file restored",
  );
  h.events.turn_start({ turnIndex: 11 }, h.ctx);
  const meter = await h.toolResult({ toolName: "write" });
  assert.match(meter.additionalContext, /transcript edit reverted: provider rejected the request \(HTTP 400\)/);
});

test("transcript file: unrelated provider failures never revert an adoption", async (t) => {
  for (const errorMessage of [
    "429 Too Many Requests: rate limit exceeded",
    "503 Service Unavailable",
    "fetch failed: ECONNRESET",
    "The operation was aborted",
  ]) {
    const h = await host(t, { config: { agents: "main=freehand" } });
    await h.prep();
    const { path: p } = JSON.parse(await h.run("transcript"));
    const doc = JSON.parse(fs.readFileSync(p, "utf8"));
    doc.entries.find((e) => e.id === "a").text = "summary of A";
    fs.writeFileSync(p, JSON.stringify(doc));
    await h.prep();
    const before = h.branch.length;
    await h.events.turn_end(
      {
        turnIndex: 10,
        message: { role: "assistant", stopReason: "error", errorMessage, usage: usage() },
        toolResults: [],
      },
      h.ctx,
    );
    const undone = h.branch
      .slice(before)
      .filter((e) => e.customType === BATCH_ENTRY && e.data?.edits?.some((edit) => edit.replacement === null));
    assert.equal(undone.length, 0, errorMessage);
    const after = JSON.parse(fs.readFileSync(p, "utf8")).entries;
    assert.match(
      after.find((e) => e.id === "a")?.text ?? `missing: ${after.map((e) => e.id).join(",")}`,
      /summary of A/,
      errorMessage,
    );
    await h.events.session_shutdown({}, h.ctx);
  }
});

test("transcript file: cache-aware timing defers a warm-cache break, leaves the file untouched, and applies after a model change", async (t) => {
  const h = await host(t, { config: { agents: "main=freehand", editTiming: "cache-aware" } });
  for (let i = 0; i < 12; i++)
    h.branch.push({
      id: `big${i}`,
      type: "message",
      message: { role: "user", content: `big ${i} ` + "z".repeat(20000) },
    });
  await h.prep();
  await h.observe(); // A provider request must happen before the cache is warm.
  const { path: p } = JSON.parse(await h.run("transcript"));
  const doc = JSON.parse(fs.readFileSync(p, "utf8"));
  doc.entries.find((e) => e.id === "a").text = "summary of A";
  fs.writeFileSync(p, JSON.stringify(doc));
  const before = transactionCommits(h).length;
  await h.prep();
  assert.equal(transactionCommits(h).length, before, "warm cache defers");
  assert.match(
    JSON.parse(fs.readFileSync(p, "utf8")).entries.find((e) => e.id === "a").text,
    /summary of A/,
    "model content untouched",
  );
  h.events.turn_start({ turnIndex: 5 }, h.ctx);
  const meter = await h.toolResult({ toolName: "write" });
  assert.match(meter.additionalContext, /transcript edit deferred \(cache, ~\d+ calls to break even\)/);
  h.ctx.model = { ...model, id: "other" };
  await h.prep();
  assert.equal(transactionCommits(h).length, before + 1, "cold cache applies");
  const applied = JSON.parse(fs.readFileSync(p, "utf8")).entries.find((e) => e.id === "a").text;
  assert.match(applied, /^\[FH a; recall\]\nsummary of A$/);
});

test("transcript file: cache-aware timing applies a warm-cache edit inside the last 8k tokens", async (t) => {
  const h = await host(t, { config: { agents: "main=freehand", editTiming: "cache-aware" } });
  await h.prep();
  await h.observe(); // A provider request must happen before the cache is warm.
  const { path: p } = JSON.parse(await h.run("transcript"));
  const doc = JSON.parse(fs.readFileSync(p, "utf8"));
  doc.entries.find((e) => e.id === "c").text = "summary of C";
  fs.writeFileSync(p, JSON.stringify(doc));
  await h.prep();
  assert.equal(transactionCommits(h).length, 1);
  assert.match(
    JSON.parse(fs.readFileSync(p, "utf8")).entries.find((e) => e.id === "c").text,
    /^\[FH c; recall\]\nsummary of C$/,
  );
});

test("transcript file: immediate timing applies the same warm-cache edit", async (t) => {
  const h = await host(t, { config: { agents: "main=freehand" } });
  for (let i = 0; i < 12; i++)
    h.branch.push({
      id: `big${i}`,
      type: "message",
      message: { role: "user", content: `big ${i} ` + "z".repeat(20000) },
    });
  await h.prep();
  await h.observe(); // A provider request must happen before the cache is warm.
  const { path: p } = JSON.parse(await h.run("transcript"));
  const doc = JSON.parse(fs.readFileSync(p, "utf8"));
  doc.entries.find((e) => e.id === "a").text = "summary of A";
  fs.writeFileSync(p, JSON.stringify(doc));
  await h.prep();
  assert.equal(transactionCommits(h).length, 1);
  assert.match(
    JSON.parse(fs.readFileSync(p, "utf8")).entries.find((e) => e.id === "a").text,
    /^\[FH a; recall\]\nsummary of A$/,
  );
});

test("transcript editor appends one atomic transaction, settles on evidence, and meter details stays user-only", async (t) => {
  const h = await host(t, { ui: true, config: { agents: "main=freehand" } });
  await h.prep();
  const status = j(await h.run("transcript"));
  const batchBefore = h.branch.filter((e) => e.customType === BATCH_ENTRY).length;
  let prefill = "";
  h.ctx.ui.editor = async (_title, text) => {
    prefill = text;
    const doc = j(text);
    doc.entries.find((e) => e.id === "a").text = "editor summary";
    return JSON.stringify(doc, null, 2);
  };
  h.confirmQueue.push(true);
  const applied = await h.run("transcript edit");
  assert.match(applied, /applied as one reversible transaction/);
  assert.equal(transactionCommits(h).length, 1);
  assert.equal(
    h.branch.filter((e) => e.customType === BATCH_ENTRY).length,
    batchBefore,
    "adoption is one transaction, not multi-entry",
  );
  assert.match(prefill, /"id": "a"/);
  assert.match(readEdits(h.branch).get("a"), /^\[FH a; recall\]\neditor summary$/);
  assert.match(fs.readFileSync(status.path, "utf8"), /editor summary/);
  assert.equal(
    transactionEntries(h).some((e) => e.data?.kind === "settle"),
    false,
    "not settled before evidence",
  );
  await h.toolResult({ toolName: "write" });
  assert.equal(
    transactionEntries(h).some((e) => e.data?.kind === "settle"),
    true,
    "settled by a later tool result",
  );
  const insp = await h.execute({ action: "meter" });
  assert.doesNotMatch(
    insp,
    /childUsage|nativeLedger|overlay|latestRequest/,
    "model-facing meter has no details report",
  );
  const prompt = await h.prep();
  assert(!prompt.systemPrompt.join("\n").includes("childUsage"), "prompt has no details report");
  const details = j(await h.run("meter details"));
  assert.equal(details.overlay.status, "measured");
  assert(details.overlay.projection.delta < 0);
  assert.equal(details.overlay.afterRequestStatus, "pending");
  h.branch.push({
    id: "a3",
    type: "message",
    message: {
      role: "assistant",
      provider: "test",
      model: "model",
      stopReason: "stop",
      timestamp: 2,
      content: [text("later")],
      usage: usage(),
    },
  });
  const received = j(await h.run("meter details"));
  assert.equal(received.overlay.afterRequestStatus, "received");
  assert.equal(received.overlay.afterRequest.entryId, "a3");
  assert.equal(received.estimate.tokens, 1234);
});

test("transcript editor cancel, missing UI and validation leave no transaction", async (t) => {
  const h = await host(t, { ui: true });
  await h.prep();
  h.ctx.ui.editor = async () => undefined;
  assert.match(await h.run("transcript edit"), /cancelled/);
  assert.equal(transactionEntries(h).length, 0);
  delete h.ctx.ui.editor;
  assert.match(await h.run("transcript edit"), /ctx\.ui\.editor/);
  assert.equal(transactionEntries(h).length, 0);
  h.ctx.ui.editor = async (_title, text) => text.replace('"id": "a"', '"id": "forged"');
  assert.match(await h.run("transcript edit"), /rejected/);
  assert.equal(transactionEntries(h).length, 0, "a stale or fabricated change is rejected whole");
  h.ctx.ui.editor = async (_title, text) => {
    const doc = j(text);
    doc.entries.find((e) => e.id === "a").text = "short";
    return JSON.stringify(doc, null, 2);
  };
  const before = h.branch.length;
  assert.match(await h.run("transcript edit"), /cancelled/);
  assert.equal(h.branch.length, before, "declining the review writes nothing");
});

test("transcript range validates exact group ids and stages one transaction", async (t) => {
  const h = await host(t, { ui: true, config: { agents: "main=freehand" } });
  h.branch[1].message.content = h.branch[1].message.content.filter((block) => block.type !== "thinking");
  h.branch.push(msg("u3", "user", "later request"));
  await h.prep();
  h.observe();
  h.ctx.ui.editor = async () => "range summary";
  assert.match(await h.run("transcript range turn:missing g:u1"), /not an exact group ID/);
  assert.equal(transactionCommits(h).length, 0);
  h.confirmQueue.push(true);
  assert.match(await h.run("transcript range g:u1 g:a1"), /applied as one reversible transaction/);
  assert.equal(transactionCommits(h).length, 1);
  const projected = h.observe().messages;
  assert(!projected.some((message) => message.toolCallId === "a"), "the whole group is omitted");
  assert(
    projected.some((message) => message.role === "user" && String(message.content).includes("range summary")),
    "the summary note is projected",
  );
});

test("transcript range no-arg form lists groups, accepts exact ids and needs a summary", async (t) => {
  const h = await host(t, { ui: true, config: { agents: "main=freehand" } });
  h.branch[1].message.content = h.branch[1].message.content.filter((block) => block.type !== "thinking");
  h.branch.push(msg("u3", "user", "later request"));
  await h.prep();
  h.observe();
  h.ctx.ui.editor = async () => undefined;
  h.queue.push(
    (options) => options.find((option) => option.startsWith("g:u1 ")),
    (options) => options.find((option) => option.startsWith("g:a1 ")),
  );
  assert.match(await h.run("transcript range"), /no summary/);
  assert.equal(transactionCommits(h).length, 0);
  h.ctx.ui.editor = async () => "interactive summary";
  h.queue.push(
    (options) => options.find((option) => option.startsWith("g:u1 ")),
    (options) => options.find((option) => option.startsWith("g:a1 ")),
  );
  h.confirmQueue.push(true);
  assert.match(await h.run("transcript range"), /applied as one reversible transaction/);
  assert.equal(transactionCommits(h).length, 1);
});

test("transcript rollback previews status and inverse and requires confirmation", async (t) => {
  const h = await host(t, { ui: true, config: { agents: "main=freehand" } });
  await h.prep();
  h.ctx.ui.editor = async (_title, text) => {
    const doc = j(text);
    doc.entries.find((e) => e.id === "a").text = "rollback me";
    return JSON.stringify(doc, null, 2);
  };
  h.confirmQueue.push(true);
  await h.run("transcript edit");
  assert.equal(transactionCommits(h).length, 1);
  h.confirmQueue.push(false);
  assert.match(await h.run("transcript rollback"), /cancelled/);
  assert.equal(transactionRollbacks(h).length, 0);
  h.confirmQueue.push(true);
  assert.match(await h.run("transcript rollback"), /rolled back exactly/);
  assert.equal(transactionRollbacks(h).length, 1);
  assert.equal(readEdits(h.branch).has("a"), false);
  const preview = h.dialogs.find((dialog) => dialog.title === "Roll back transcript transaction");
  assert.match(preview.message, /Status: pending/);
  assert.match(preview.message, /Recorded inverse:/);
  assert.match(preview.message, /"replacement": null/);
});
