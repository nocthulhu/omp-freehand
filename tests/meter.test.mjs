import assert from "node:assert/strict";
import test from "node:test";
import { meterLine } from "../src/resources.ts";

const NOW = 1_800_000_000_000;
const STATS = {
  input: 290000,
  output: 0,
  cacheRead: 710000,
  cacheWrite: 0,
  totalTokens: 1200000,
  cost: 0.84,
  subagentCost: 0,
};

function meterCtx({ context = {}, stats = STATS } = {}) {
  return {
    getContextUsage: async () => ({ tokens: 84000, contextWindow: 1000000, percent: 8.4, ...context }),
    sessionManager: { getUsageStatistics: () => ({ ...stats }) },
  };
}
function frozen(t, now = NOW) {
  t.mock.timers.enable({ apis: ["Date"], now });
  t.after(() => t.mock.timers.reset());
}
const state = (patch = {}) => ({ observedTurns: 12, started: NOW - 372000, ...patch });
const FREE_STATS = {
  input: 290000,
  output: 44120,
  cacheRead: 710000,
  cacheWrite: 0,
  totalTokens: 1044120,
  cost: 0.84,
  subagentCost: 0,
};
const assistantUsage = (input = 84000, cacheRead = 0, cacheWrite = 0) => ({
  input,
  output: 1,
  cacheRead,
  cacheWrite,
  cost: { total: 0 },
});
function freehandCtx({
  context = {},
  stats = FREE_STATS,
  branch = [{ type: "message", message: { role: "assistant", usage: assistantUsage() } }],
  header = { timestamp: NOW - 372000 },
} = {}) {
  return {
    getContextUsage: async () => ({ tokens: 84000, contextWindow: 1000000, percent: 8.4, ...context }),
    sessionManager: { getUsageStatistics: () => ({ ...stats }), getBranch: () => branch, getHeader: () => header },
  };
}

test("known values render the neutral meter line", async (t) => {
  frozen(t);
  const line = await meterLine(meterCtx(), state(), { turn: 12 });
  assert.equal(line, "[meter] turn 12 | ctx 84k/1M (8.4%) | tok 1.2M cached 71% | $0.84 | 6m12s");
});

test("unknown values render as question marks", async () => {
  const line = await meterLine({}, {}, {});
  assert.equal(line, "[meter] turn ? | ctx ?/? (?) | tok ? cached ? | ? | ?");
});

test("turn falls back to observedTurns and accepts zero", async (t) => {
  frozen(t);
  const fallback = await meterLine(meterCtx(), state(), {});
  assert.ok(fallback.startsWith("[meter] turn 12 | "));
  const zero = await meterLine(meterCtx(), state(), { turn: 0 });
  assert.ok(zero.startsWith("[meter] turn 0 | "));
});

test("compact k/M formatting covers token counts and window sizes", async () => {
  const rows = [
    [{ tokens: 999, contextWindow: 1000, percent: 0 }, "ctx 999/1k"],
    [{ tokens: 1500, contextWindow: 2400000, percent: 0.0625 }, "ctx 1.5k/2.4M"],
    [{ tokens: 1200000, contextWindow: 1000000, percent: 100 }, "ctx 1.2M/1M"],
    [{ tokens: 1000000, contextWindow: 1000000, percent: 100 }, "ctx 1M/1M"],
  ];
  for (const [context, fragment] of rows) {
    const line = await meterLine(meterCtx({ context }), state(), { turn: 1 });
    assert.ok(line.includes(` | ${fragment} (`), `${line} should include ${fragment}`);
  }
  const statsLine = await meterLine(meterCtx({ stats: { ...STATS, totalTokens: 1_200_000 } }), state(), { turn: 1 });
  assert.ok(statsLine.includes(" | tok 1.2M cached 71% | "));
  const kStats = await meterLine(meterCtx({ stats: { ...STATS, totalTokens: 84000 } }), state(), { turn: 1 });
  assert.ok(kStats.includes(" | tok 84k cached 71% | "));
  const cacheStats = await meterLine(meterCtx({ stats: { ...STATS, input: 295000, cacheRead: 705000 } }), state(), {
    turn: 1,
  });
  assert.ok(cacheStats.includes(" cached 70.5% | "));
});

test("context percent uses the reported value, falls back to tokens/window, and keeps zero", async (t) => {
  frozen(t);
  const reported = await meterLine(meterCtx({ context: { percent: 12.34 } }), state(), { turn: 1 });
  assert.ok(reported.includes(" (12.3%) | "));
  const fallback = await meterLine(meterCtx({ context: { percent: undefined } }), state(), { turn: 1 });
  assert.ok(fallback.includes(" (8.4%) | "));
  const zero = await meterLine(meterCtx({ context: { percent: 0 } }), state(), { turn: 1 });
  assert.ok(zero.includes(" (0%) | "));
});

test("elapsed formatting uses seconds, minutes, and hours", async (t) => {
  frozen(t);
  for (const [started, expected] of [
    [NOW - 45000, "45s"],
    [NOW - 372000, "6m12s"],
    [NOW - 3723000, "1h2m"],
  ]) {
    const line = await meterLine(meterCtx(), state({ started }), { turn: 1 });
    assert.ok(line.endsWith(` | ${expected}`), `${line} should end with ${expected}`);
  }
});

test("transcript status is appended only when provided and stays on one line", async (t) => {
  frozen(t);
  const rejected = await meterLine(meterCtx(), state(), {
    turn: 12,
    transcriptStatus: "transcript edit rejected: stale fingerprint",
  });
  assert.ok(rejected.endsWith(" | transcript edit rejected: stale fingerprint"));
  const applied = await meterLine(meterCtx(), state(), { turn: 12, transcriptStatus: "transcript edit applied" });
  assert.ok(applied.endsWith(" | transcript edit applied"));
  const absent = await meterLine(meterCtx(), state(), { turn: 12, transcriptStatus: null });
  assert.ok(!absent.includes("transcript edit"));
  const multiline = await meterLine(meterCtx(), state(), {
    turn: 12,
    transcriptStatus: "transcript edit rejected:\n  stale",
  });
  assert.equal(multiline.split("\n").length, 1);
  assert.ok(multiline.endsWith(" | transcript edit rejected: stale"));
});

test("the line contains no hints, tool names, or candidate IDs", async (t) => {
  frozen(t);
  const lines = [
    await meterLine(meterCtx(), state(), { turn: 12 }),
    await meterLine(meterCtx(), state(), { turn: 12, transcriptStatus: "transcript edit applied" }),
    await meterLine({}, {}, {}),
  ];
  for (const line of lines) {
    const low = line.toLowerCase();
    for (const word of ["freehand_context", "drop", "shorten", "no action"])
      assert.ok(!low.includes(word), `${line} should not include ${word}`);
  }
});

test("freehand style renders the FreeHand status_line with window and known cost", async (t) => {
  frozen(t);
  const line = await meterLine(freehandCtx(), state({ meterStyle: "freehand" }), { turn: 12 });
  assert.equal(
    line,
    "[harness] turn 12 | context 84,000 / 1,000,000 tokens | total in 1,000,000 (cached 710,000) out 44,120 | $0.84 | 6.2 min elapsed",
  );
});

test("freehand style omits an unknown window and an unknown cost", async (t) => {
  frozen(t);
  const noWindow = await meterLine(
    freehandCtx({ context: { contextWindow: undefined } }),
    state({ meterStyle: "freehand" }),
    { turn: 12 },
  );
  assert.equal(
    noWindow,
    "[harness] turn 12 | context 84,000 tokens | total in 1,000,000 (cached 710,000) out 44,120 | $0.84 | 6.2 min elapsed",
  );
  const noCost = await meterLine(
    freehandCtx({ stats: { ...FREE_STATS, cost: undefined } }),
    state({ meterStyle: "freehand" }),
    { turn: 12 },
  );
  assert.equal(
    noCost,
    "[harness] turn 12 | context 84,000 / 1,000,000 tokens | total in 1,000,000 (cached 710,000) out 44,120 | 6.2 min elapsed",
  );
  // Providers that report usage only on the final message: mid-run totals are unknown, not zero.
  const unreported = await meterLine(
    freehandCtx({
      stats: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, subagentCost: 0 },
    }),
    state({ meterStyle: "freehand" }),
    { turn: 12 },
  );
  assert.equal(
    unreported,
    "[harness] turn 12 | context 84,000 / 1,000,000 tokens | total in ? (cached ?) out ? | 6.2 min elapsed",
  );
});

test("freehand context uses the latest assistant input and falls back to host usage", async (t) => {
  frozen(t);
  const latest = await meterLine(
    freehandCtx({
      branch: [{ type: "message", message: { role: "assistant", usage: assistantUsage(94000, 2000, 0) } }],
    }),
    state({ meterStyle: "freehand" }),
    { turn: 12 },
  );
  assert.ok(latest.includes(" | context 96,000 / 1,000,000 tokens | "), latest);
  const fallback = await meterLine(
    freehandCtx({ context: { tokens: 88000 }, branch: [] }),
    state({ meterStyle: "freehand" }),
    { turn: 12 },
  );
  assert.ok(fallback.startsWith("[harness] turn 12 | context 88,000 / 1,000,000 tokens | "), fallback);
});

test("freehand style keeps transcript status appended and percent style unchanged", async (t) => {
  frozen(t);
  const status = await meterLine(freehandCtx(), state({ meterStyle: "freehand" }), {
    turn: 12,
    transcriptStatus: "transcript edit rejected: stale fingerprint",
  });
  assert.ok(status.endsWith(" | 6.2 min elapsed | transcript edit rejected: stale fingerprint"), status);
  const percent = await meterLine(meterCtx(), state({ meterStyle: "percent" }), { turn: 12 });
  assert.equal(percent, "[meter] turn 12 | ctx 84k/1M (8.4%) | tok 1.2M cached 71% | $0.84 | 6m12s");
});
