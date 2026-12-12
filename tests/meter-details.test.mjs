import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { latestRecordedRequest, measureContextEdit, meterDetails } from "../src/resources.ts";

const MODEL = { provider: "anthropic", id: "claude-test" };
const STATS = {
  input: 290000,
  output: 44120,
  cacheRead: 710000,
  cacheWrite: 0,
  totalTokens: 1044120,
  cost: 0.84,
  subagentCost: 0,
};
const CONTEXT = { tokens: 84000, contextWindow: 1000000, percent: 8.4 };
const usageOf = (input, output, cacheRead, cacheWrite, cost = 0.01) => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  cost: { total: cost },
});
const assistant = (id, usage, patch = {}) => ({
  id,
  type: "message",
  message: {
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    stopReason: "stop",
    timestamp: 1_800_000_000_000,
    content: [{ type: "text", text: "ok" }],
    usage,
    ...patch,
  },
});
const user = (id, content) => ({ id, type: "message", message: { role: "user", content } });
const auxCall = (id, usage) => ({
  id,
  type: "model_usage",
  purpose: "title",
  api: "anthropic-messages",
  provider: "anthropic",
  model: "claude-haiku",
  usage,
  stopReason: "stop",
});
const bare = (role, content) => ({ role, content });
const ctxWith = (branch, model = MODEL) => ({ model, sessionManager: { getBranch: () => branch } });
// Session with no persisted root file: the tree view is unavailable.
const stockCtx = (branch) => ({
  agent: { kind: "main" },
  model: MODEL,
  getContextUsage: async () => ({ ...CONTEXT }),
  sessionManager: { getBranch: () => branch, getUsageStatistics: () => ({ ...STATS }) },
});
// Persisted main session; child journals are read from dir/root/.
function journalCtx(dir, entries, { agent = "main" } = {}) {
  const rootFile = path.join(dir, "root.jsonl");
  const header = { type: "session", id: "root", timestamp: "2026-12-10T10:00:00.000Z", cwd: dir };
  return {
    agent: { kind: agent },
    model: MODEL,
    getContextUsage: async () => ({ ...CONTEXT }),
    sessionManager: {
      getSessionId: () => "root",
      getSessionFile: () => rootFile,
      getHeader: () => header,
      getEntries: () => entries,
      getBranch: () => entries,
      getUsageStatistics: () => ({ ...STATS }),
    },
  };
}
function journalDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fh-meter-details-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function writeJournal(folder, name, rows) {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `${name}.jsonl`), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}
const childRows = (id, parentToolCallId, usage, content = [{ type: "text", text: "done" }]) => [
  { type: "session", id, timestamp: "2026-12-10T10:01:00.000Z", cwd: "child" },
  { type: "session_init", id: `${id}-init`, timestamp: "2026-12-10T10:01:00.000Z", agent: "task", parentToolCallId },
  {
    type: "message",
    id: `${id}-a1`,
    timestamp: "2026-12-10T10:01:01.000Z",
    message: { role: "assistant", provider: "anthropic", model: "claude-test", content, usage },
  },
];
const taskCall = (id, taskId) =>
  assistant(id, usageOf(1000, 50, 0, 0), {
    stopReason: "toolUse",
    content: [{ type: "toolCall", id: taskId, name: "task", arguments: {} }],
  });

test("latest request keeps uncached, read and write apart and sums input only when all are known", () => {
  const r = latestRecordedRequest(
    ctxWith([assistant("a1", { input: 1000, output: 300, cacheRead: 5000, cacheWrite: 200, cost: { total: 0.01 } })]),
  );
  assert.equal(r.status, "recorded");
  assert.equal(r.quality, "reported");
  assert.equal(r.entryId, "a1");
  assert.deepEqual(r.usage, { uncached: 1000, cacheRead: 5000, cacheWrite: 200, input: 6200, output: 300 });
  assert.deepEqual(r.coverage, { uncached: true, cacheRead: true, cacheWrite: true, input: true, output: true });
  assert.equal(r.at, 1_800_000_000_000);
  assert.equal(r.matchesCurrentModel, true);
});

test("partial usage leaves unreported fields unknown and the total input unknown", () => {
  const r = latestRecordedRequest(ctxWith([assistant("a1", { input: 1000, output: 20 })]));
  assert.equal(r.quality, "partial");
  assert.deepEqual(r.usage, { uncached: 1000, cacheRead: null, cacheWrite: null, input: null, output: 20 });
  assert.deepEqual(r.coverage, { uncached: true, cacheRead: false, cacheWrite: false, input: false, output: true });
});

test("a missing cost does not make reported token fields partial", () => {
  const r = latestRecordedRequest(ctxWith([assistant("a1", { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 })]));
  assert.equal(r.quality, "reported");
  assert.equal(r.usage.input, 8);
  assert.equal("reportedCostUSD" in r.usage, false);
});

test("zero-filled usage is unknown, never zero; absent usage is missing", () => {
  const zero = latestRecordedRequest(
    ctxWith([assistant("a1", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } })]),
  );
  assert.equal(zero.status, "recorded");
  assert.equal(zero.quality, "zero-or-unreported");
  assert.deepEqual(zero.usage, { uncached: null, cacheRead: null, cacheWrite: null, input: null, output: null });
  assert.deepEqual(zero.coverage, {
    uncached: false,
    cacheRead: false,
    cacheWrite: false,
    input: false,
    output: false,
  });
  const missing = latestRecordedRequest(ctxWith([assistant("a1", undefined)]));
  assert.equal(missing.quality, "missing");
  assert.equal(missing.usage.input, null);
});

test("latest request is the newest received response; no older, auxiliary or pending row replaces it", () => {
  const branch = [
    assistant("a1", usageOf(1000, 10, 0, 0)),
    assistant("a2", usageOf(0, 0, 0, 0, 0)),
    auxCall("x1", usageOf(5000, 1, 0, 0, 0.5)),
    user("u1", "next question"),
  ];
  const r = latestRecordedRequest(ctxWith(branch));
  assert.equal(r.entryId, "a2");
  assert.equal(r.quality, "zero-or-unreported");
  assert.equal(r.usage.input, null);
  assert.equal(r.usage.uncached, null);
  assert.equal(latestRecordedRequest(ctxWith([user("u0", "hello")])).status, "none");
});

test("latest request reports model match and degrades to unavailable without a readable branch", () => {
  const branch = [assistant("a1", usageOf(1, 1, 1, 1, 0))];
  assert.equal(
    latestRecordedRequest(ctxWith(branch, { provider: "openai", id: "gpt-test" })).matchesCurrentModel,
    false,
  );
  assert.equal(latestRecordedRequest({ sessionManager: { getBranch: () => branch } }).matchesCurrentModel, null);
  assert.equal(latestRecordedRequest({}).status, "unavailable");
  assert.equal(latestRecordedRequest(undefined).status, "unavailable");
  assert.equal(
    latestRecordedRequest({
      sessionManager: {
        getBranch: () => {
          throw new Error("boom");
        },
      },
    }).status,
    "unavailable",
  );
});

test("measureContextEdit is undefined when the visible text sequence is unchanged", () => {
  const messages = [bare("user", "hi"), bare("toolResult", [{ type: "text", text: "file body" }])];
  assert.equal(measureContextEdit(messages, messages), undefined);
  assert.equal(measureContextEdit([bare("user", "x")], [bare("user", [{ type: "text", text: "x" }])]), undefined);
  assert.equal(measureContextEdit([], []), undefined);
  // Signatures, images, reasoning and tool-call arguments are not visible text.
  const before = [
    bare("assistant", [
      { type: "thinking", thinking: "plan A", thinkingSignature: "SIG-A" },
      { type: "text", text: "answer", textSignature: "T-A" },
      { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
    ]),
    bare("user", [
      { type: "image", data: "AAAA", mimeType: "image/png" },
      { type: "text", text: "look" },
    ]),
  ];
  const after = [
    bare("assistant", [
      { type: "thinking", thinking: "plan B", thinkingSignature: "SIG-B" },
      { type: "text", text: "answer", textSignature: "T-B" },
      { type: "toolCall", id: "c1", name: "bash", arguments: { command: "pwd" } },
    ]),
    bare("user", [
      { type: "image", data: "BBBB", mimeType: "image/png" },
      { type: "text", text: "look" },
    ]),
  ];
  assert.equal(measureContextEdit(before, after), undefined);
});

test("measureContextEdit counts visible UTF-8 bytes, not characters, code units or tokens", () => {
  const before = [
    {
      role: "toolResult",
      toolCallId: "t1",
      toolName: "read",
      content: [{ type: "text", text: "\u00e9\u20ac\u{1F600}" }],
    },
  ];
  const after = [
    { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "\u00e9" }] },
  ];
  const r = measureContextEdit(before, after);
  assert.equal(r.unit, "utf8-bytes");
  assert.equal(r.before, 9); // 2 + 3 + 4 bytes; only 4 UTF-16 code units
  assert.equal(r.after, 2);
  assert.equal(r.delta, -7);
  assert.match(r.scope, /UTF-8 bytes/);
  assert.match(r.scope, /Not tokens/);
  assert.equal(Object.hasOwn(r, "tokens"), false);
  // Text that changes without changing its byte count is still a measured change with delta 0.
  const same = measureContextEdit([bare("user", "ab")], [bare("user", "cd")]);
  assert.equal(same.before, 2);
  assert.equal(same.after, 2);
  assert.equal(same.delta, 0);
});

test("measureContextEdit measures decomposed and composed text by their encoded bytes", () => {
  const r = measureContextEdit([bare("user", "e\u0301")], [bare("user", "\u00e9")]);
  assert.equal(r.before, 3); // e (1) + combining acute (2)
  assert.equal(r.after, 2); // precomposed e-acute (2)
  assert.equal(r.delta, -1);
});

test("measureContextEdit counts summary and execution text and honors excludeFromContext", () => {
  const shown = measureContextEdit(
    [{ role: "bashExecution", command: "ls", output: "\u00e9", excludeFromContext: false }],
    [],
  );
  assert.equal(shown.before, 4); // 'ls' (2) + e-acute (2)
  assert.equal(shown.after, 0);
  assert.equal(
    measureContextEdit([{ role: "bashExecution", command: "ls", output: "secret", excludeFromContext: true }], []),
    undefined,
  );
  const summary = measureContextEdit(
    [],
    [{ role: "compactionSummary", summary: "h\u00e9llo", tokensBefore: 10, timestamp: 1 }],
  );
  assert.equal(summary.before, 0);
  assert.equal(summary.after, 6); // h (1) + e-acute (2) + llo (3)
  assert.equal(summary.delta, 6);
});

test("meterDetails reuses the branch and native ledgers and reports them without adding them", async () => {
  const report = await meterDetails(
    stockCtx([assistant("a1", { input: 1000, output: 300, cacheRead: 5000, cacheWrite: 200, cost: { total: 0.01 } })]),
  );
  assert.equal(report.branch.input, 1000); // usageFrom's own uncached input total
  assert.equal(report.branch.cacheRead, 5000);
  assert.equal(report.nativeLedger.recordedUSD.total, 0.84);
  assert.equal(report.nativeLedger.recordedTokens.input, 290000);
  assert.equal(report.latestRequest.usage.input, 6200);
  assert.equal(report.tree.status, "unavailable");
  assert.equal(report.childUsage.status, "unavailable");
  assert.equal(report.estimate.tokens, 84000);
});

test("overlay keeps the measured post-edit request apart from the estimate and pending until a later response", async () => {
  const before = [
    { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "X".repeat(5000) }] },
  ];
  const after = [
    { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "[shortened]" }] },
  ];
  const first = assistant("a1", { input: 1000, output: 300, cacheRead: 5000, cacheWrite: 200, cost: { total: 0.01 } });
  const beforeRequest = latestRecordedRequest(ctxWith([first]));
  const projection = measureContextEdit(before, after);
  // The edit is applied but no response has been recorded since.
  let report = await meterDetails(stockCtx([first]), { projection, beforeRequest });
  assert.equal(report.overlay.status, "measured");
  assert.equal(report.overlay.projection.before, 5000);
  assert.equal(report.overlay.projection.after, 11);
  assert.equal(report.overlay.projection.delta, -4989);
  assert.equal(report.overlay.afterRequestStatus, "pending");
  assert.equal(report.overlay.requestDelta, null);
  // The next response arrives after the edit.
  const second = assistant("a2", { input: 900, output: 120, cacheRead: 6000, cacheWrite: 0, cost: { total: 0.009 } });
  const afterRequest = latestRecordedRequest(ctxWith([first, second]));
  report = await meterDetails(stockCtx([first, second]), { projection, beforeRequest, afterRequest });
  assert.equal(report.overlay.afterRequestStatus, "received");
  assert.equal(report.overlay.afterRequest.usage.input, 6900);
  assert.equal(report.overlay.requestDelta.uncached, -100);
  assert.equal(report.overlay.requestDelta.cacheRead, 1000);
  assert.equal(report.overlay.requestDelta.cacheWrite, -200);
  assert.equal(report.overlay.requestDelta.input, 700);
  assert.equal(report.overlay.requestDelta.output, -180);
  assert.equal(report.estimate.tokens, 84000);
  assert.match(report.estimate.source, /not provider-measured/);
  // The same response as before the edit is still pending, not received.
  report = await meterDetails(stockCtx([first]), { projection, beforeRequest, afterRequest: beforeRequest });
  assert.equal(report.overlay.afterRequestStatus, "pending");
  // A zero-filled later response is received but its values stay unknown.
  const zeroed = assistant("a3", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } });
  const zeroedBranch = [first, second, zeroed];
  report = await meterDetails(stockCtx(zeroedBranch), {
    projection,
    beforeRequest,
    afterRequest: latestRecordedRequest(ctxWith(zeroedBranch)),
  });
  assert.equal(report.overlay.afterRequestStatus, "received");
  assert.equal(report.overlay.afterRequest.quality, "zero-or-unreported");
  assert.equal(report.overlay.requestDelta.input, null);
  // No visible text change: nothing to compare. No measurement at all: nothing reported.
  report = await meterDetails(stockCtx([first]), { projection: undefined, beforeRequest });
  assert.equal(report.overlay.status, "no-visible-text-change");
  assert.equal(report.overlay.afterRequestStatus, "not-applicable");
  report = await meterDetails(stockCtx([first]));
  assert.equal(report.overlay.status, "none");
});

test("linked children report exact totals only when every linked call reported them", async (t) => {
  const dir = journalDir(t);
  writeJournal(
    path.join(dir, "root"),
    "child-1",
    childRows("child-1", "task-1", { input: 400, output: 20, cacheRead: 100, cacheWrite: 0, cost: { total: 0.002 } }),
  );
  const report = await meterDetails(journalCtx(dir, [user("r1", "go"), taskCall("r2", "task-1")]));
  assert.equal(report.tree.status, "recorded-partial");
  assert.equal(report.childUsage.status, "linked-incomplete");
  assert.equal(report.childUsage.calls, 1);
  assert.equal(report.childUsage.unlinkedJournals, 0);
  assert.equal(report.childUsage.tokens.input, 400);
  assert.equal(report.childUsage.tokens.cacheRead, 100);
  assert.equal(report.childUsage.tokens.cacheWrite, 0); // a reported zero stays zero
  assert.equal(report.branch.calls, 1);
});

test("unlinked and unmatched descendants make child totals unknown, not zero", async (t) => {
  const dir = journalDir(t);
  const rootDir = path.join(dir, "root");
  // Linked child with partial usage (no cache fields), which calls a grandchild.
  writeJournal(
    rootDir,
    "child-1",
    childRows("child-1", "task-1", { input: 400, output: 20 }, [
      { type: "toolCall", id: "task-2", name: "task", arguments: {} },
    ]),
  );
  // Linked grandchild with complete usage.
  writeJournal(
    path.join(rootDir, "child-1"),
    "gc-1",
    childRows("gc-1", "task-2", { input: 150, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } }),
  );
  // Two journals whose parent task calls were never recorded: unlinked descendants.
  writeJournal(
    path.join(rootDir, "child-1"),
    "gc-orphan",
    childRows("gc-orphan", "ghost-2", { input: 8888, output: 1 }),
  );
  writeJournal(rootDir, "orphan-1", childRows("orphan-1", "ghost-task", { input: 9999, output: 1 }));
  const report = await meterDetails(journalCtx(dir, [user("r1", "go"), taskCall("r2", "task-1")]));
  assert.equal(report.tree.status, "recorded-partial");
  assert.equal(report.childUsage.status, "partial");
  assert.equal(report.childUsage.linkedSessions, 2);
  assert.equal(report.childUsage.unlinkedJournals, 2);
  assert.equal(report.childUsage.calls, 2);
  // Totals are unknown; the subtotal sums only reported values and excludes the unlinked 8888 and 9999.
  assert.equal(report.childUsage.tokens.input, null);
  assert.equal(report.childUsage.knownSubtotal.input, 550);
  assert.equal(report.childUsage.fieldCoverage.input, 2);
  assert.equal(report.childUsage.fieldCoverage.cacheRead, 1);
  assert.equal(report.tree.ownAndAuxiliary.recordedTokens.input, 1000);
});

test("a task call without a child journal is unknown, not zero", async (t) => {
  const dir = journalDir(t);
  const report = await meterDetails(journalCtx(dir, [user("r1", "go"), taskCall("r2", "task-1")]));
  assert.equal(report.tree.status, "no-linked-child-journals");
  assert.equal(report.childUsage.status, "unknown");
  assert.equal(report.childUsage.unknownTaskCalls, 1);
  assert.equal(report.childUsage.calls, 0);
  assert.equal(report.childUsage.tokens.input, null);
});

test("no task calls means no child usage recorded, with explicit null totals", async (t) => {
  const dir = journalDir(t);
  const report = await meterDetails(journalCtx(dir, [user("r1", "go"), assistant("r2", usageOf(1000, 50, 0, 0))]));
  assert.equal(report.tree.status, "no-recorded-task-calls");
  assert.equal(report.childUsage.status, "none-recorded");
  assert.equal(report.childUsage.calls, 0);
  assert.equal(report.childUsage.tokens.input, null);
  assert.equal(report.childUsage.knownSubtotal.input, null);
});

test("unavailable tree leaves child usage unknown while the branch still reports", async (t) => {
  const dir = journalDir(t);
  const entries = [user("r1", "go"), taskCall("r2", "task-1")];
  const sub = await meterDetails(journalCtx(dir, entries, { agent: "subagent" }));
  assert.equal(sub.tree.status, "unavailable");
  assert.equal(sub.childUsage.status, "unavailable");
  assert.equal(sub.childUsage.tokens.input, null);
  assert.equal(sub.latestRequest.status, "recorded");
  assert.equal(sub.branch.calls, 1);
  const unpersisted = await meterDetails(stockCtx(entries));
  assert.equal(unpersisted.tree.status, "unavailable");
  assert.equal(unpersisted.childUsage.status, "unavailable");
});

test("meterDetails degrades to explicit unavailable sections on a malformed context", async () => {
  const report = await meterDetails({});
  assert.equal(report.latestRequest.status, "unavailable");
  assert.equal(report.branch.status, "unavailable");
  assert.equal(report.nativeLedger.status, "unavailable");
  assert.equal(report.tree.status, "unavailable");
  assert.equal(report.childUsage.status, "unavailable");
  assert.equal(report.overlay.status, "none");
  assert.equal(report.estimate.tokens, null);
  const absent = await meterDetails(undefined);
  assert.equal(absent.latestRequest.status, "unavailable");
  assert.equal(absent.tree.status, "unavailable");
});
