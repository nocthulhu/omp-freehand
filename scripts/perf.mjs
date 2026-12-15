// No provider calls. Synthetic local CPU microbench; medians of alternating rounds.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { prepareSelectedTactics } from "../src/prompt.ts";
import { cachedPrompt } from "../src/perf.ts";
import { scanContextBranch, readEdits, isResult } from "../src/context.ts";
const base = ["Ordinary native system prompt.\n<repo-rules>\nPreserve project rules.\n</repo-rules>"];
const project = () => {
  const tactics = prepareSelectedTactics(base, "minimal");
  return { prepared: { blocks: base }, tactics, report: { chars: tactics.blocks.join("\n").length } };
};
const state = { promptMode: "minimal" };
const cached = () => cachedPrompt(state, base, project);
assert.deepEqual(project(), cached());
const branch = Array.from({ length: 24000 }, (_, i) =>
  i % 8 === 0
    ? {
        type: "custom",
        customType: "local.omp-freehand.context-edit.v1",
        data: { id: `r${i % 300}`, replacement: "short" },
      }
    : i % 2 === 0
      ? {
          type: "message",
          message: {
            role: "toolResult",
            toolCallId: `r${i % 6000}`,
            toolName: "read",
            content: [{ type: "text", text: "x".repeat(128) }],
          },
        }
      : { type: "message", message: { role: "assistant", content: [] } },
);
const positions = new Map(Array.from({ length: 1000 }, (_, i) => [`r${i}`, [i]]));
function separateScans() {
  const counts = new Map();
  for (const e of branch)
    if (e.type === "message" && isResult(e.message))
      counts.set(e.message.toolCallId, (counts.get(e.message.toolCallId) ?? 0) + 1);
  const ambiguous = new Set([...counts].filter(([, n]) => n > 1).map(([id]) => id));
  for (const [id, list] of positions) if (list.length > 1) ambiguous.add(id);
  return { ambiguous, edits: readEdits(branch) };
}
const combinedScan = () => scanContextBranch(branch, positions, true);
assert.deepEqual(separateScans(), combinedScan());
const median = (xs) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];
let sink = 0;
function compare(name, a, b, n) {
  for (let i = 0; i < 30; i++) {
    a();
    b();
  }
  const timings = [[], []];
  for (let r = 0; r < 9; r++) {
    for (const k of r % 2 ? [1, 0] : [0, 1]) {
      const f = k ? b : a,
        t = performance.now();
      for (let i = 0; i < n; i++) {
        const v = f();
        sink += v?.edits?.size ?? v?.report?.chars ?? 0;
      }
      timings[k].push((performance.now() - t) / n);
    }
  }
  const baseline = median(timings[0]),
    newer = median(timings[1]);
  return {
    name,
    iterationsPerRound: n,
    rounds: 9,
    baselineMedianMs: baseline,
    currentMedianMs: newer,
    ratioCurrentToBaseline: newer / baseline,
    changePercent: (newer / baseline - 1) * 100,
  };
}
const report = {
  node: process.version,
  platform: process.platform,
  scope:
    "Local synthetic CPU only; no inference, provider cache, actual OMP event runtime or billing. Cache-hit workload is deliberately favorable. Cold/miss includes key construction. Timing varies by machine.",
  cases: [
    compare("exact repeated prompt/tactics projection (warm cache)", project, cached, 150),
    compare(
      "forced cache miss with equal source contents",
      project,
      () => cachedPrompt({ promptMode: "minimal" }, base, project),
      100,
    ),
    compare("24,000-entry branch scan with edits and duplicates", separateScans, combinedScan, 100),
  ],
  fixture: {
    promptChars: base[0].length,
    branchEntries: branch.length,
    activePositions: positions.size,
  },
  cacheStats: state.perf,
  parity: "assert.deepEqual passed for all compared operations",
  sink,
};
console.log(JSON.stringify(report, null, 2));
