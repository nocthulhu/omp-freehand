import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { ENTRY, BATCH_ENTRY } from "../src/common.ts";
import {
  scanContextBranch,
  readEdits,
  historySearch,
  textOf,
  eligible,
  shortIdOf,
  resolveToolCallId,
} from "../src/context.ts";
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

test("no branch reads for help, prompt, breakdown", async (t) => {
  const h = await host(t);
  await h.prep();
  const before = h.branchReads;
  for (const action of ["help", "prompt", "breakdown", "pulse", "models", "effort"]) await h.execute({ action });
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
  assert.match(await h.execute({ action: "drop", ids: ["missing"] }), /not found/);
  assert.equal(readEdits(h.branch).size, 0, "nothing applicable appends nothing");
  assert.match(
    await h.execute({ action: "drop", ids: ["a", "missing"] }),
    /^Dropped 1 result \(≈\d+ tokens\); skipped 1: 1 not found\.$/,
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
    /^Nothing dropped; skipped 100: 100 not found\.$/,
  );
  assert.match(
    await h.execute({ action: "drop", ids: ["c", ...Array.from({ length: 99 }, (_, i) => `missing${i}`)] }),
    /^Dropped 1 result \(≈\d+ tokens\); skipped 99: 99 not found\.$/,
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
  assert.equal(Object.hasOwn(row, "editable"), false, "editable: true is omitted from lean inspect rows");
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
  assert.equal(Object.hasOwn(afterDrop, "editable"), false, "editable: true is omitted from lean inspect rows");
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
  const viaCommandRow = j(await viaCommand.execute({ action: "inspect" })).results.find((r) => r.id === "img2");
  assert.equal(Object.hasOwn(viaCommandRow, "editable"), false, "editable: true is omitted from lean inspect rows");
});

const FC_SUFFIX = "0f1ce2184c0adb8c016b21650ec86887d28c25e12274a41472";
const openaiId = (hex) => `call_${hex}|fc_${FC_SUFFIX}`;
const pushLongResult = (h, id, body, tool = "read") =>
  h.branch.push({ id: `long-entry-${h.branch.length}`, type: "message", message: result(id, tool, body) });

test("shortIdOf and resolveToolCallId accept exact/unique prefixes and reject ambiguity or short prefixes", () => {
  const a = openaiId("eab100c051684c979941c7dc0b90649d");
  const b = openaiId("fbb100c051684c979941c7dc0b90649d");
  assert.equal(a.length, 91);
  assert.equal(shortIdOf("a", ["a", "b"]), "a");
  assert.equal(shortIdOf("abcdef", ["abcdef", "abcdefg"]), "abcdef");
  assert.equal(shortIdOf(a, [a, b]), a.slice(0, 12));
  assert.equal(shortIdOf(a, [a, b]).length, 12);
  assert.equal(shortIdOf(a, [a]), a.slice(0, 12));
  assert.equal(shortIdOf(a, [a, b], 20), a.slice(0, 20));
  const p1 = `call_0123456789aa|fc_${FC_SUFFIX}`;
  const p2 = `call_0123456789bb|fc_${FC_SUFFIX}`;
  assert.equal(p1.slice(0, 15), p2.slice(0, 15));
  assert.equal(shortIdOf(p1, [p1, p2]), p1.slice(0, 16), "shortId extends past minLen until unique");
  assert.equal(shortIdOf(p1, [p1, p2]).length, 16);
  assert.equal(shortIdOf(p1, [p1, p1 + "x"]), p1, "id that prefixes another falls back to full id");

  assert.deepEqual(resolveToolCallId(a, [a, b]), { ok: true, id: a });
  assert.deepEqual(resolveToolCallId(`  ${a.slice(0, 12)}  `, [a, b]), { ok: true, id: a });
  assert.deepEqual(resolveToolCallId("a", ["a", "abc"]), { ok: true, id: "a" }, "exact match beats prefix");
  assert.deepEqual(resolveToolCallId(p1.slice(0, 16), [p1, p2]), { ok: true, id: p1 });
  assert.deepEqual(resolveToolCallId(p1.slice(0, 12), [p1, p2]), {
    ok: false,
    reason: "ambiguous",
    matches: [p1, p2],
  });
  const many = Array.from({ length: 7 }, (_, i) => `call_sharedprefix${i}`);
  const amb = resolveToolCallId("call_shared", many);
  assert.equal(amb.ok, false);
  assert.equal(amb.reason, "ambiguous");
  assert.equal(amb.matches.length, 5);
  assert.deepEqual(resolveToolCallId("call_", [p1, p2]), { ok: false, reason: "not-found" });
  assert.deepEqual(resolveToolCallId("abc", [p1, p2]), { ok: false, reason: "not-found" });
  assert.deepEqual(resolveToolCallId("call_0123456", [p1, p2], 20), { ok: false, reason: "not-found" });
  assert.deepEqual(resolveToolCallId("call_zzzzzz", [a, b]), { ok: false, reason: "not-found" });
});

test("long OpenAI-style tool result IDs work with short prefixes for edits, restore, and transcript export", async (t) => {
  const h = await host(t);
  const idA = openaiId("eab100c051684c979941c7dc0b90649d");
  const idB = openaiId("fbb100c051684c979941c7dc0b90649d");
  pushLongResult(h, idA, "Long result A " + "A".repeat(500));
  pushLongResult(h, idB, "Long result B " + "B".repeat(500), "bash");
  h.branch.push(msg("u-long", "user", "follow-up after long results"));
  h.observe();

  const insp = j(await h.execute({ action: "inspect" }));
  const rowA = insp.results.find((r) => r.id === idA);
  const rowB = insp.results.find((r) => r.id === idB);
  assert.ok(rowA && rowB, "inspect lists long IDs");
  assert.equal(rowA.shortId, idA.slice(0, 12));
  assert.equal(rowB.shortId, idB.slice(0, 12));
  assert.equal(
    Object.hasOwn(
      insp.results.find((r) => r.id === "a"),
      "shortId",
    ),
    false,
  );

  const shortA = rowA.shortId;
  assert.match(await h.execute({ action: "shorten", id: shortA, summary: "summary A" }), /Saved/);
  assert.ok(readEdits(h.branch).get(idA).startsWith(`[FH ${idA}; recall]`));
  const recalled = await h.execute({ action: "recall", id: idA.slice(0, 8) });
  assert.match(recalled, /Long result A/);
  assert.match(await h.execute({ action: "drop", id: idA.slice(0, 10) }), /Saved for subsequent requests/);
  assert.equal(readEdits(h.branch).get(idA), `[FH ${idA}; recall]`);
  assert.match(await h.execute({ action: "restore", id: idA.slice(0, 9) }), /^Cleared 1 edits on current branch/);
  assert.equal(readEdits(h.branch).has(idA), false);

  assert.match(await h.execute({ action: "shorten", id: rowB.shortId, summary: "summary B" }), /Saved/);
  assert.match(await h.execute({ action: "restore", ids: [rowB.shortId] }), /^Cleared 1 edits on current branch/);
  assert.equal(readEdits(h.branch).has(idB), false);

  const exported = j(await h.execute({ action: "transcript_export", ids: [idB.slice(0, 12)] }));
  assert.deepEqual(exported.ids, [idB]);
  assert.equal(j(fs.readFileSync(exported.path)).results[0].id, idB);
  assert.equal(j(await h.execute({ action: "transcript_discard" })).discarded, true);
  const exportedSingle = j(await h.execute({ action: "transcript_export", id: idA.slice(0, 12) }));
  assert.deepEqual(exportedSingle.ids, [idA]);
  assert.equal(j(await h.execute({ action: "transcript_discard" })).discarded, true);
});

test("ambiguous prefixes are rejected for single edits and export, and skipped with a reason in batch drop", async (t) => {
  const h = await host(t);
  const id1 = openaiId("abc12345678900000000000000000000");
  const id2 = openaiId("abc12345678911111111111111111111");
  pushLongResult(h, id1, "Ambiguous result one " + "1".repeat(500));
  pushLongResult(h, id2, "Ambiguous result two " + "2".repeat(500));
  h.branch.push(msg("u-amb", "user", "follow-up"));
  h.observe();

  const ambiguous = "call_abc123456";
  assert.ok(id1.startsWith(ambiguous) && id2.startsWith(ambiguous));
  for (const action of ["drop", "shorten", "recall"])
    assert.equal(
      await h.execute({ action, id: ambiguous, ...(action === "shorten" ? { summary: "summary" } : {}) }),
      "Ambiguous ID prefix; supply a longer prefix or full ID from inspect.",
    );
  assert.match(await h.execute({ action: "recall", id: "call_" }), /Result not found/);

  assert.match(
    await h.execute({ action: "drop", ids: [ambiguous] }),
    /^Nothing dropped; skipped 1: 1 ambiguous prefix\.$/,
  );
  assert.equal(readEdits(h.branch).size, 0);

  const mixed = await h.execute({ action: "drop", ids: [id1.slice(0, 18), ambiguous] });
  assert.match(mixed, /^Dropped 1 result \(≈\d+ tokens\); skipped 1: 1 ambiguous prefix\.$/);
  assert.deepEqual([...readEdits(h.branch).keys()], [id1]);

  const dedup = await h.execute({ action: "drop", ids: [id2.slice(0, 18), id2.slice(0, 20)] });
  assert.match(dedup, /^Dropped 1 result \(≈\d+ tokens\); skipped 1: 1 duplicate ID\.$/);
  assert.equal(readEdits(h.branch).get(id2), `[FH ${id2}; recall]`);
  const lastBatch = h.branch.filter((e) => e.customType === BATCH_ENTRY).at(-1);
  assert.equal(lastBatch.data.edits.length, 1);
  assert.equal(readEdits(h.branch).size, 2);

  assert.equal(
    await h.execute({ action: "restore", id: ambiguous }),
    "Ambiguous ID prefix; supply a longer prefix or full ID from inspect.",
  );
  assert.match(await h.execute({ action: "restore", id: id1.slice(0, 18) }), /^Cleared 1 edits on current branch/);
  assert.equal(readEdits(h.branch).has(id1), false);

  const exportOut = await h.execute({ action: "transcript_export", ids: [ambiguous] });
  assert.match(exportOut, /Transcript operation failed: Error: Ambiguous ID prefix/);
});

test("inspect emits lean JSON with pageSize/level=compact controls, shortIds, and omitted default fields", async (t) => {
  const h = await host(t);
  const idA = openaiId("eab100c051684c979941c7dc0b90649d");
  const idB = openaiId("fbb100c051684c979941c7dc0b90649d");
  pushLongResult(h, idA, "Inspect long A " + "A".repeat(500));
  pushLongResult(h, idB, "Inspect long B " + "B".repeat(500), "bash");
  h.branch.push(msg("u-inspect", "user", "follow-up"));
  h.observe();

  const raw = await h.execute({ action: "inspect" });
  const lean = j(raw);
  assert.equal(lean.pageSize, 25);
  assert.equal(lean.returned, 5);
  assert.equal(lean.total, 5);
  assert.equal(lean.nextOffset, null);
  assert.equal(Object.hasOwn(lean, "assistantEdits"), false, "assistantEdits omitted when off and unsaved");
  assert.ok(lean.reclaimable.top.length > 0, "inspect keeps reclaimable.top");
  assert.equal(Object.hasOwn(lean.reclaimable.top[0], "id"), true);
  assert.ok(lean.reclaimable.economics, "inspect keeps economics telemetry");
  assert.equal(Object.hasOwn(lean.reclaimable.economics, "scope"), false, "economics prose scope omitted");
  assert.equal(raw.includes("UTF-8/4 token estimates"), false);

  const rowA = lean.results.find((r) => r.id === "a");
  assert.equal(Object.hasOwn(rowA, "shortId"), false);
  assert.equal(Object.hasOwn(rowA, "visibleChars"), false);
  assert.equal(Object.hasOwn(rowA, "edited"), false);
  assert.equal(Object.hasOwn(rowA, "savedEdit"), false);
  assert.equal(Object.hasOwn(rowA, "editable"), false);
  const longRow = lean.results.find((r) => r.id === idA);
  assert.equal(longRow.shortId, idA.slice(0, 12));
  assert.equal(longRow.shortId.length, 12);

  const paged = j(await h.execute({ action: "inspect", pageSize: 2 }));
  assert.equal(paged.pageSize, 2);
  assert.equal(paged.returned, 2);
  assert.equal(paged.results.length, 2);
  assert.equal(paged.nextOffset, 2);
  const pagedNext = j(await h.execute({ action: "inspect", pageSize: 2, offset: 2 }));
  assert.equal(pagedNext.offset, 2);
  assert.equal(pagedNext.returned, 2);
  assert.equal(pagedNext.nextOffset, 4);
  assert.equal(
    j(await h.execute({ action: "inspect", pageSize: 0 })).pageSize,
    25,
    "strict-schema pageSize: 0 uses default page size",
  );
  assert.equal(j(await h.execute({ action: "inspect", pageSize: 1 })).returned, 1);
  const clampedHigh = j(await h.execute({ action: "inspect", pageSize: 999 }));
  assert.equal(clampedHigh.pageSize, 50);
  assert.equal(clampedHigh.returned, 5);

  const compact = j(await h.execute({ action: "inspect", level: "compact" }));
  assert.equal(compact.pageSize, 15);
  assert.equal(Object.hasOwn(compact.reclaimable, "top"), false);
  assert.equal(Object.hasOwn(compact.reclaimable, "economics"), false);
  assert.equal(compact.returned, 5);
  const compactPaged = j(await h.execute({ action: "inspect", level: "compact", pageSize: 2 }));
  assert.equal(compactPaged.pageSize, 2);
  assert.equal(compactPaged.returned, 2);

  await h.run("assistant on");
  const assistantInspect = j(await h.execute({ action: "inspect" }));
  assert.deepEqual(assistantInspect.assistantEdits, { enabled: true, saved: 0 });

  assert.match(await h.execute({ action: "shorten", id: "a", summary: "brief" }), /Saved/);
  const editedInspect = j(await h.execute({ action: "inspect" }));
  const editedRow = editedInspect.results.find((r) => r.id === "a");
  assert.equal(editedRow.edited, true);
  assert.equal(editedRow.savedEdit, true);
  assert.ok(editedRow.visibleChars < editedRow.chars);
  assert.equal(Object.hasOwn(editedRow, "editable"), false);

  const media = await host(t, { config: { agents: "main=native", mediaEdits: "off" } });
  media.branch.push({
    id: "img-inspect",
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: "img-inspect",
      toolName: "read",
      content: [text("frame"), { type: "image", data: "A".repeat(400), mimeType: "image/png" }],
    },
  });
  media.observe();
  const mediaInspect = j(await media.execute({ action: "inspect" }));
  const mediaRow = mediaInspect.results.find((r) => r.id === "img-inspect");
  assert.equal(mediaRow.editable, false);
  assert.equal(Object.hasOwn(mediaRow, "visibleChars"), false);
  assert.equal(Object.hasOwn(mediaRow, "edited"), false);
  assert.equal(Object.hasOwn(mediaRow, "savedEdit"), false);
  assert.equal(mediaRow.nonTextBlocks, 1);
  assert.ok(mediaRow.mediaBytes > 0);
});

test("inspect pages long rows within the model-visible text budget without dropping candidates", async (t) => {
  const h = await host(t);
  const ids = Array.from({ length: 50 }, (_, i) => openaiId(i.toString(16).padStart(2, "0").padEnd(32, "a")));
  for (const id of ids) pushLongResult(h, id, 'Quoted "\\"' + "\\".repeat(64) + " output".repeat(80));
  h.branch.push(msg("u-inspect-budget", "user", "continue"));
  h.observe();

  for (const level of ["compact", undefined]) {
    const first = await h.execute({ action: "inspect", level, pageSize: 50 });
    const expectedTotal = j(first).total;
    const seen = [];
    let offset = 0;
    do {
      const raw = offset === 0 ? first : await h.execute({ action: "inspect", level, pageSize: 50, offset });
      const page = j(raw);
      const lines = raw.split("\n");
      assert.ok(raw.length <= 3_700);
      assert.ok(lines.every((line) => line.length < 400));
      assert.equal(page.offset, offset);
      assert.equal(page.pageSize, 50);
      assert.equal(page.returned, page.results.length);
      assert.ok(page.returned > 0 && page.returned < 50);
      for (const row of page.results) {
        assert.ok(lines.some((line) => line.includes(`"id":"${row.id}"`) && line.includes('"preview":')));
        seen.push(row.id);
      }
      const end = offset + page.returned;
      assert.equal(page.nextOffset, end < expectedTotal ? end : null);
      offset = page.nextOffset;
    } while (offset !== null);
    assert.equal(seen.length, expectedTotal);
    assert.equal(new Set(seen).size, expectedTotal);
    assert.deepEqual(
      seen.filter((id) => ids.includes(id)),
      ids,
    );
    const beyond = j(await h.execute({ action: "inspect", level, offset: expectedTotal + 1 }));
    assert.deepEqual(beyond.results, []);
    assert.equal(beyond.nextOffset, null);
  }
});

test("inspect short IDs do not resolve to inactive results on the recorded branch", async (t) => {
  const h = await host(t);
  const activeId = openaiId("eab100c051684c979941c7dc0b90649d");
  const prefix = activeId.slice(0, 12);
  const archivedIds = [prefix, openaiId("eab100c051614c979941c7dc0b90649d")];
  for (const id of archivedIds) pushLongResult(h, id, "Archived result " + "B".repeat(500));
  pushLongResult(h, activeId, "Live result " + "A".repeat(500));
  h.branch.push(msg("u-with-history", "user", "follow-up after compaction"));
  await h.events.context(
    {
      messages: h.branch
        .filter((entry) => entry.type === "message" && !archivedIds.includes(entry.message.toolCallId))
        .map((entry) => entry.message),
    },
    h.ctx,
  );

  const { results } = j(await h.execute({ action: "inspect", level: "compact" }));
  assert.ok(results.every((row) => !archivedIds.includes(row.id)));
  const { shortId } = results.find((row) => row.id === activeId);
  assert.ok(shortId.length < activeId.length);
  assert.match(await h.execute({ action: "recall", id: shortId }), /Live result/);
  assert.match(await h.execute({ action: "shorten", id: shortId, summary: "live summary" }), /Saved/);
  assert.deepEqual([...readEdits(h.branch).keys()], [activeId]);
  assert.match(await h.execute({ action: "restore", id: shortId }), /Cleared 1 edits/);
  assert.match(await h.execute({ action: "drop", ids: [shortId] }), /Dropped 1 result/);
  assert.deepEqual([...readEdits(h.branch).keys()], [activeId]);
});

test("single drop of an already-dropped result reports already dropped, and cache trims ids[]", async (t) => {
  const h = await host(t);
  h.observe();
  assert.match(await h.execute({ action: "drop", id: "a" }), /Saved/);
  assert.match(await h.execute({ action: "drop", id: "a" }), /already dropped/i);
  const cached = j(await h.execute({ action: "cache", ids: ["  b  "] }));
  assert.equal(cached.targets[0].id, "b");
  assert.equal(cached.targets[0].status, "editable");
});

test("cache and groups include droppable media tool results when mediaEdits is drop", async (t) => {
  const h = await host(t);
  h.branch.push({
    id: "m-img",
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: "img1",
      toolName: "read",
      content: [
        { type: "text", text: "image caption" },
        { type: "image", data: "A".repeat(4_000), mimeType: "image/png" },
      ],
    },
  });
  h.observe();
  const cached = j(await h.execute({ action: "cache", id: "img1" }));
  assert.equal(cached.targets[0].status, "editable");
  const grouped = j(await h.execute({ action: "groups" }));
  assert.ok(grouped.activeEligible >= 4, "media result is counted in activeEligible");
});
