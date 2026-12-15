import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { ENTRY, BATCH_ENTRY } from "../src/common.ts";
import { scanContextBranch, readEdits, historySearch, textOf, eligible } from "../src/context.ts";
import { text, result, msg, model, sample, host, j } from "./helpers/freehand-host.mjs";

test("combined branch scan parity including inactive ambiguity and removals", () => {
  const branch = [
    ...sample(),
    { type: "custom", customType: ENTRY, data: { id: "a", replacement: "short" } },
    {
      type: "custom",
      customType: BATCH_ENTRY,
      data: {
        edits: [
          { id: "a", replacement: null },
          { id: "b", replacement: "small" },
        ],
      },
    },
    { id: "r4", type: "message", message: result("c", "grep", "duplicate") },
  ];
  const r = scanContextBranch(branch, new Map([["a", [0, 1]]]), true);
  assert.deepEqual(r.edits, readEdits(branch));
  assert.deepEqual([...r.ambiguous].sort(), ["a", "c"]);
  assert.equal(scanContextBranch(branch, new Map(), false).edits.size, 0);
});

test("history search excludes reasoning/tool arguments and is literal", () => {
  const b = sample();
  assert.equal(historySearch(b, "[abc]", 0).totalMatches, 4);
  assert.equal(historySearch(b, "REASON_SECRET", 0).totalMatches, 0);
  assert.equal(historySearch(b, "private argument", 0).totalMatches, 0);
  assert.equal(historySearch(b, "a\nb", 0).status, "invalid-query");
});

test("history bounds and cancellation", () => {
  const r = historySearch([msg("h", "user", "x".repeat(100000) + "tail")], "tail", 0);
  assert.equal(r.coverage, "partial");
  assert.equal(r.totalMatches, 0);
  assert.equal(historySearch(sample(), "abc", 0, AbortSignal.abort()).status, "cancelled");
});

test("no branch reads for help, prompt, skills, breakdown", async (t) => {
  const h = await host(t);
  await h.prep();
  const before = h.branchReads;
  for (const action of ["help", "prompt", "skills", "breakdown", "pulse", "models", "effort"])
    await h.execute({ action });
  assert.equal(h.branchReads, before);
});

test("user context edit lifecycle and untouched raw original", async (t) => {
  const h = await host(t);
  h.observe();
  const orig = textOf(h.branch[2].message);
  assert.match(await h.execute({ action: "shorten", id: "a", summary: "summary" }), /Saved/);
  assert(
    h
      .observe()
      .messages.find((x) => x.toolCallId === "a")
      .content[0].text.includes("summary"),
  );
  assert.equal(textOf(h.branch[2].message), orig);
  assert.match(await h.execute({ action: "recall", id: "a" }), /Case \[ABC\]/);
  await h.execute({ action: "restore", id: "a" });
  assert.equal(h.observe(), undefined);
});

test("batch export apply atomic, exact metadata and cleanup", async (t) => {
  const h = await host(t);
  h.observe();
  const e = j(await h.execute({ action: "transcript_export", ids: ["a", "b"] }));
  const data = j(fs.readFileSync(e.path));
  data.results[0].text = "short";
  data.results[1].text = null;
  fs.writeFileSync(e.path, JSON.stringify(data));
  const a = j(await h.execute({ action: "transcript_apply" }));
  assert.equal(a.applied, 2);
  assert.equal(readEdits(h.branch).size, 2);
  assert(!fs.existsSync(e.path));
  await h.execute({ action: "restore", ids: ["a", "b"] });
  assert.equal(readEdits(h.branch).size, 0);
});

test("batch tampering rejects entire transaction and discards on demand", async (t) => {
  const h = await host(t);
  h.observe();
  const e = j(await h.execute({ action: "transcript_export", ids: ["a", "b"] }));
  const data = j(fs.readFileSync(e.path));
  data.results[0].text = "short";
  data.results[1].id = "forged";
  fs.writeFileSync(e.path, JSON.stringify(data));
  assert.match(await h.execute({ action: "transcript_apply" }), /failed/);
  assert.equal(readEdits(h.branch).size, 0);
  await h.execute({ action: "transcript_discard" });
  assert(!fs.existsSync(e.path));
});

test("duplicate result and non-text edits refused", async (t) => {
  const h = await host(t);
  h.branch.push({ id: "dup", type: "message", message: result("a", "read", "duplicate") });
  h.observe();
  assert.match(await h.execute({ action: "shorten", id: "a", summary: "short" }), /unambiguous/);
  assert.match(await h.execute({ action: "recall", id: "a" }), /Ambiguous/);
});

test("pause bypasses edits and assistant grant remains off", async (t) => {
  const h = await host(t);
  h.observe();
  await h.execute({ action: "shorten", id: "a", summary: "summary" });
  await h.run("edits pause");
  assert.equal(h.observe(), undefined);
  assert.match(await h.execute({ action: "shorten", id: "b", summary: "short" }), /paused/);
  await h.run("edits resume");
  assert(
    h
      .observe()
      .messages.find((x) => x.toolCallId === "a")
      .content[0].text.includes("summary"),
  );
  assert.equal(j(await h.execute({ action: "assistant_inspect" })).enabled, false);
});

test("context explorer browse and confirmed exact restoration", async (t) => {
  const h = await host(t, { ui: true });
  h.observe();
  await h.execute({ action: "shorten", id: "a", summary: "summary" });
  h.observe();
  h.queue.push("Group by batch", 0, 0);
  await h.run("explore");
  assert.match(h.notifications.at(-1).x, /Recorded original/);
  h.queue.push("Restore saved overlay", 0);
  h.confirmQueue.push(false);
  await h.run("explore");
  assert.equal(readEdits(h.branch).size, 1);
  h.queue.push("Restore saved overlay", 0);
  h.confirmQueue.push(true);
  await h.run("explore");
  assert.equal(readEdits(h.branch).size, 0);
});

test("batch drop applies every applicable id once, reports skips by reason, and accepts up to 100 ids", async (t) => {
  const h = await host(t);
  h.observe();
  const insp = j(await h.execute({ action: "inspect" }));
  assert.equal(insp.reclaimable.eligibleCount, 3);
  assert.equal(insp.reclaimable.top[0].id, "b");
  assert.match(await h.execute({ action: "drop", id: "a", ids: ["b"] }), /not both/);
  assert.match(await h.execute({ action: "drop", ids: ["a", "a"] }), /distinct/);
  assert.match(await h.execute({ action: "drop", ids: ["assistant:msg1:" + "a".repeat(64)] }), /Assistant/);
  assert.match(await h.execute({ action: "drop", ids: ["missing"] }), /not eligible/);
  assert.equal(readEdits(h.branch).size, 0, "nothing applicable appends nothing");
  assert.match(
    await h.execute({ action: "drop", ids: ["a", "missing"] }),
    /^Dropped 1 result \(≈\d+ tokens\); skipped 1: 1 not eligible\.$/,
  );
  assert.equal(readEdits(h.branch).size, 1);
  assert.match(
    await h.execute({ action: "drop", ids: ["a", "b"] }),
    /^Dropped 1 result \(≈\d+ tokens\); skipped 1: 1 already edited\.$/,
  );
  assert.equal(readEdits(h.branch).size, 2);
  assert.match(
    await h.execute({ action: "drop", ids: Array.from({ length: 101 }, (_, i) => `x${i}`) }),
    /1–100 distinct/,
  );
  assert.match(
    await h.execute({ action: "drop", ids: Array.from({ length: 100 }, (_, i) => `missing${i}`) }),
    /^Nothing dropped; skipped 100: 100 not eligible\.$/,
  );
  assert.match(
    await h.execute({ action: "drop", ids: ["c", ...Array.from({ length: 99 }, (_, i) => `missing${i}`)] }),
    /^Dropped 1 result \(≈\d+ tokens\); skipped 99: 99 not eligible\.$/,
  );
  assert.equal(readEdits(h.branch).size, 3);
});

test("aborted signal cancels batch and single drop without editing", async (t) => {
  const h = await host(t);
  h.observe();
  const ac = new AbortController();
  ac.abort();
  assert.equal(await h.execute({ action: "drop", ids: ["a"] }, h.ctx, ac.signal), "Cancelled.");
  assert.equal(readEdits(h.branch).size, 0, "aborted batch drop appends nothing");
  assert.equal(await h.execute({ action: "drop", id: "a" }, h.ctx, ac.signal), "Cancelled.");
  assert.equal(readEdits(h.branch).size, 0, "aborted single drop appends nothing");
  assert.match(await h.execute({ action: "drop", id: "a" }), /Saved for subsequent requests/);
  assert.equal(readEdits(h.branch).size, 1, "unaborted drop still applies");
});

test("edit timing also governs freehand_context edits: cache-aware holds a costly edit while the cache is warm", async (t) => {
  const dropped = (out) =>
    (out?.messages ?? []).find((m) => m.toolCallId === "a")?.content?.[0]?.text?.startsWith("[FH a;");
  for (const timing of ["immediate", "cache-aware"]) {
    const h = await host(t, { config: { agents: "main=native", editTiming: timing } });
    h.branch.push(msg("u3", "user", "long follow-up " + "Z".repeat(60000)));
    h.observe();
    await h.prep();
    const reply = await h.execute({ action: "drop", ids: ["a"] });
    const out = await h.observe();
    if (timing === "immediate") {
      assert.ok(dropped(out), "immediate applies the drop at once");
      assert.doesNotMatch(reply, /cache-aware/);
    } else {
      assert.ok(!dropped(out), "cache-aware holds the drop while the cache is warm and the edit would not pay off");
      assert.match(reply, /cache-aware/);
      h.ctx.model = { ...h.ctx.model, id: "other-model" };
      assert.ok(dropped(await h.observe()), "a cold cache (model switch) releases the held edit");
    }
  }
});

test("strict-schema empty defaults do not break drop, restore, or dynamic tools", async (t) => {
  const h = await host(t);
  h.observe();
  const batch = await h.execute({
    action: "drop",
    id: "",
    ids: ["a"],
    query: "",
    offset: 0,
    summary: "",
    level: "",
  });
  assert.doesNotMatch(batch, /not both/);
  assert.match(batch, /^Dropped 1 result \(≈\d+ tokens\)\.$/);
  assert.equal(readEdits(h.branch).get("a"), "[FH a; recall]");
  assert.match(await h.execute({ action: "drop", id: "b", ids: [] }), /Saved for subsequent requests/);
  assert.equal(readEdits(h.branch).get("b"), "[FH b; recall]");
  assert.match(await h.execute({ action: "restore", id: "", ids: ["a"] }), /^Cleared 1 edits on current branch/);
  assert.equal(readEdits(h.branch).has("a"), false);
  assert.equal(readEdits(h.branch).get("b"), "[FH b; recall]");
  const status = j(await h.execute({ action: "tools", id: "", ids: [] }));
  assert.equal(status.enabled, false);
  assert.equal(typeof status.note, "string");
});

test("inspect is lean with bounded row previews while meter keeps full telemetry", async (t) => {
  const h = await host(t);
  h.observe();
  const lean = j(await h.execute({ action: "inspect" }));
  assert.equal(lean.profile, "context");
  assert.equal(lean.contextEdits.mode, "active");
  assert.equal(lean.context.tokens, 1234);
  assert.equal(lean.reclaimable.eligibleCount, 3);
  assert.equal(typeof lean.note, "string");
  assert.ok(lean.note.length > 0);
  assert.equal(lean.results.length, 3);
  for (const row of lean.results) {
    assert.equal(typeof row.preview, "string");
    assert.ok(row.preview.length > 0, `row ${row.id} has a preview`);
    assert.ok(row.preview.length <= 64, `row ${row.id} preview is bounded`);
  }
  for (const key of ["prompt", "effort", "usage", "resources", "liveUsage", "usageScope"])
    assert.equal(Object.hasOwn(lean, key), false, `inspect omits ${key}`);
  const meter = j(await h.execute({ action: "meter" }));
  for (const key of ["prompt", "effort", "usage", "resources", "liveUsage", "usageScope"])
    assert.ok(Object.hasOwn(meter, key), `meter includes ${key}`);
});

test("batch drop replaces a shortened overlay with the marker and then skips it as already edited", async (t) => {
  const h = await host(t);
  h.observe();
  const summary = "S".repeat(60);
  assert.match(await h.execute({ action: "shorten", id: "a", summary }), /Saved/);
  assert.match(await h.execute({ action: "drop", ids: ["a"] }), /^Dropped 1 result \(≈\d+ tokens\)\.$/);
  const marker = "[FH a; recall]";
  assert.ok(marker.length < summary.length);
  const out = h.observe();
  assert.deepEqual(out.messages.find((m) => m.toolCallId === "a").content, [{ type: "text", text: marker }]);
  assert.match(await h.execute({ action: "drop", ids: ["a"] }), /^Nothing dropped; skipped 1: 1 already edited\.$/);
  assert.equal(readEdits(h.branch).get("a"), marker);
});

test("snapcompact image tool results are inspectable, droppable, restorable, and single-droppable", async (t) => {
  const h = await host(t);
  const imageContent = [
    { type: "text", text: "[Tool result text: compacted PNG frame(s)]" },
    { type: "image", data: "A".repeat(4000), mimeType: "image/png" },
  ];
  h.branch.push({
    id: "img1",
    type: "message",
    message: { role: "toolResult", toolCallId: "img1", toolName: "read", content: imageContent },
  });
  h.observe();
  const insp = j(await h.execute({ action: "inspect" }));
  const row = insp.results.find((r) => r.id === "img1");
  assert.ok(row, "inspect lists the image result");
  assert.equal(row.editable, true);
  assert.equal(row.nonTextBlocks, 1);
  assert.equal(row.mediaBytes, 4000);
  assert.equal(insp.results[0].id, "img1", "image result sorts above smaller text rows");
  assert.match(await h.execute({ action: "drop", ids: ["img1"] }), /^Dropped 1 result/);
  const dropped = h.observe();
  assert.deepEqual(dropped.messages.find((m) => m.toolCallId === "img1").content, [
    { type: "text", text: "[FH img1; recall]" },
  ]);
  assert.match(await h.execute({ action: "restore", id: "img1" }), /^Cleared 1 edits on current branch/);
  const afterRestore = h.observe();
  const restoredMessages = afterRestore?.messages ?? h.branch.filter((e) => e.type === "message").map((e) => e.message);
  assert.deepEqual(restoredMessages.find((m) => m.toolCallId === "img1").content, imageContent);
  assert.match(await h.execute({ action: "drop", id: "img1" }), /Saved for subsequent requests/);
  assert.equal(readEdits(h.branch).get("img1"), "[FH img1; recall]");
});

test("mediaEdits off keeps visual results inspectable but undroppable until /freehand mediaEdits drop", async (t) => {
  const imageContent = () => [
    { type: "text", text: "[Tool result text: compacted PNG frame(s)]" },
    { type: "image", data: "A".repeat(4000), mimeType: "image/png" },
  ];
  const addImage = (h, id) =>
    h.branch.push({
      id,
      type: "message",
      message: { role: "toolResult", toolCallId: id, toolName: "read", content: imageContent() },
    });
  const off = await host(t, { config: { agents: "main=native", mediaEdits: "off" } });
  addImage(off, "img1");
  off.observe();
  const insp = j(await off.execute({ action: "inspect" }));
  const row = insp.results.find((r) => r.id === "img1");
  assert.ok(row, "inspect still lists the image result while mediaEdits is off");
  assert.equal(row.editable, false);
  assert.equal(row.nonTextBlocks, 1);
  assert.equal(row.mediaBytes, 4000);
  assert.match(await off.execute({ action: "drop", ids: ["img1"] }), /^Nothing dropped; skipped 1: 1 not eligible\.$/);
  assert.match(await off.execute({ action: "drop", id: "img1" }), /Choose an active droppable tool result/);
  assert.equal(readEdits(off.branch).size, 0, "refused media drops append nothing");
  assert.match(await off.run("mediaEdits drop"), /Freehand media edits: drop/);
  const afterDrop = j(await off.execute({ action: "inspect" })).results.find((r) => r.id === "img1");
  assert.equal(afterDrop.editable, true);
  assert.equal(afterDrop.nonTextBlocks, 1);
  assert.equal(afterDrop.mediaBytes, 4000);
  assert.match(await off.execute({ action: "drop", id: "img1" }), /Saved for subsequent requests/);
  assert.equal(readEdits(off.branch).get("img1"), "[FH img1; recall]");

  const viaCommand = await host(t);
  addImage(viaCommand, "img2");
  viaCommand.observe();
  assert.match(await viaCommand.run("mediaEdits off"), /Freehand media edits: off/);
  const offRow = j(await viaCommand.execute({ action: "inspect" })).results.find((r) => r.id === "img2");
  assert.equal(offRow.editable, false);
  assert.match(
    await viaCommand.execute({ action: "drop", ids: ["img2"] }),
    /^Nothing dropped; skipped 1: 1 not eligible\.$/,
  );
  assert.match(await viaCommand.execute({ action: "drop", id: "img2" }), /Choose an active droppable tool result/);
  assert.equal(readEdits(viaCommand.branch).size, 0);
  assert.match(await viaCommand.run("mediaEdits drop"), /Freehand media edits: drop/);
  assert.equal(j(await viaCommand.execute({ action: "inspect" })).results.find((r) => r.id === "img2").editable, true);
});
