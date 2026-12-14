import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { validateNativePreferences, effectiveSettingValue, effectiveUi } from "../src/settings.ts";
import { eligible } from "../src/context.ts";
import { treeResources, resourceLedger, usageFrom } from "../src/resources.ts";
import { text, result, msg, usage, model, temp, host, j } from "./helpers/freehand-host.mjs";

test("UI-only pulse never adds model context and is rate limited", async (t) => {
  const h = await host(t, {
    ui: true,
    config: { customPresets: "fx=balanced+telemetry:ui+telemetryInterval:2", agents: "main=fx" },
  });
  assert.equal(await h.toolResult(), undefined);
  await h.turn();
  assert.equal(h.widgets.length, 1);
  await h.turn();
  assert.equal(h.widgets.length, 1);
  await h.turn();
  assert.equal(h.widgets.length, 2);
  assert.equal(await h.toolResult(), undefined);
  assert.equal(j(await h.execute({ action: "meter" })).liveUsage.telemetry.mode, "ui");
});

test("headless UI-only telemetry does not query ledger or emit widgets", async (t) => {
  const h = await host(t, {
    config: { customPresets: "fx=native+contextReminders:off+telemetry:ui", agents: "main=fx" },
  });
  await h.turn();
  await h.turn();
  assert.equal(h.ledgerReads, 0);
  assert.equal(h.widgets.length, 0);
  assert.equal(await h.toolResult(), undefined);
});

test("compact auto telemetry cadence configurable, same-batch dedup", async (t) => {
  const h = await host(t, { config: { customPresets: "fx=balanced+telemetryInterval:3", agents: "main=fx" } });
  const r = await Promise.all([h.toolResult(), h.toolResult({ toolName: "bash" })]);
  assert.equal(r[0].additionalContext, r[1].additionalContext);
  await h.turn();
  assert.equal(await h.toolResult(), undefined);
  await h.turn();
  assert.equal(await h.toolResult(), undefined);
  await h.turn();
  assert((await h.toolResult()).additionalContext.includes("observed turns=3"));
  assert.equal(await h.toolResult({ toolName: "read", parentToolCallId: "nested" }), undefined);
});

test("native ledger unknown and recursive missing usage not treated as zero", () => {
  assert.equal(resourceLedger({ sessionManager: {} }).status, "unavailable");
  assert.equal(usageFrom([msg("a", "assistant", [], { usage: { input: 0, output: 0 } })]).reportedCostUSD, null);
  assert.equal(treeResources({ agent: { kind: "main" }, sessionManager: {} }).status, "unavailable");
});

test("adaptive telemetry and pressureThreshold validation and effectiveUi", () => {
  const ok = validateNativePreferences({ telemetry: "adaptive", pressureThreshold: 75 });
  assert.equal(ok.status, "native");
  assert.deepEqual(ok.ignored, []);
  assert.equal(effectiveUi(ok.preferences).adaptiveTelemetry, true);
  assert.equal(effectiveUi(ok.preferences).uiTelemetry, false);
  assert.equal(effectiveUi(ok.preferences).pressureThreshold, 75);
  assert.equal(effectiveSettingValue(ok.preferences, "telemetry"), "adaptive");
  assert.equal(validateNativePreferences({ pressureThreshold: 0 }).ignored.length, 0);
  assert.equal(validateNativePreferences({ pressureThreshold: 95 }).ignored.length, 0);
  assert.deepEqual(validateNativePreferences({ pressureThreshold: -1 }).ignored, ["pressureThreshold"]);
  assert.deepEqual(validateNativePreferences({ pressureThreshold: 96 }).ignored, ["pressureThreshold"]);
});

test("treeResources skips non-object JSONL lines without crashing or inventing usage", (t) => {
  const d = temp(t),
    rootFile = path.join(d, "root.jsonl"),
    childDir = path.join(d, "root");
  fs.mkdirSync(childDir);
  fs.writeFileSync(path.join(childDir, "bad.jsonl"), "null\n123\n[]\n");
  const r = treeResources({
    agent: { kind: "main" },
    sessionManager: {
      getSessionId: () => "root",
      getSessionFile: () => rootFile,
      getHeader: () => ({ type: "session", id: "root" }),
      getEntries: () => [{ id: "e1", type: "message", message: { role: "assistant", content: [] } }],
    },
  });
  assert.equal(r.status, "no-recorded-task-calls");
  assert.equal(r.diagnostics.skippedFiles, 1);
  assert.equal(r.ownAndAuxiliary.calls, 1);
  assert.equal(r.ownAndAuxiliary.unknownCalls, 1);
  assert.equal(r.ownAndAuxiliary.reportedCostUSD, null);
});

test("adaptive telemetry alerts on pressure and cold-cache model switch, dedups batch, and clears after batch drop", async (t) => {
  const h = await host(t, {
    config: {
      customPresets: "fx=native+contextReminders:off+telemetry:adaptive+pressureThreshold:60",
      agents: "main=fx",
    },
  });
  h.branch.push(
    { id: "r4", type: "message", message: result("big1", "read", "X".repeat(5000)) },
    { id: "r5", type: "message", message: result("big2", "bash", "Y".repeat(4500)) },
  );
  h.observe();
  h.ctx.getContextUsage = () => ({ tokens: 2000, contextWindow: 10000 });
  assert.equal(await h.events.tool_result({ toolName: "read" }, h.ctx), undefined);
  h.ctx.getContextUsage = () => ({ tokens: 6500, contextWindow: 10000 });
  const p1 = await h.events.tool_result({ toolName: "read" }, h.ctx);
  const p2 = await h.events.tool_result({ toolName: "bash" }, h.ctx);
  assert.match(p1.additionalContext, /Reclaimable≈/);
  assert.match(p1.additionalContext, /big1\(read:5000\)/);
  assert.match(p1.additionalContext, /big2\(bash:4500\)/);
  assert.match(p1.additionalContext, /freehand_context\(action="inspect"\)/);
  assert(p1.additionalContext.includes('action="drop"'));
  assert.equal(p2.additionalContext, p1.additionalContext);
  assert.match(await h.run("status"), /telemetry=adaptive/);
  assert.match(await h.run("status"), /preparedBatches=1/);
  await h.events.turn_end({ message: { role: "assistant", usage: usage() } }, h.ctx);
  assert.equal(await h.events.tool_result({ toolName: "read" }, h.ctx), undefined);
  h.ctx.getContextUsage = () => ({ tokens: 1500, contextWindow: 10000 });
  await h.prep(["base"]);
  h.ctx.model = { ...model, id: "other-model" };
  await h.prep(["base"]);
  const cold = await h.events.tool_result({ toolName: "read" }, h.ctx);
  assert.match(cold.additionalContext, /cold cache after model switch/);
  const dropMsg = await h.execute({ action: "drop", ids: ["big1", "big2"] });
  assert.match(dropMsg, /Dropped 2 results/);
  h.ctx.getContextUsage = () => ({ tokens: 7500, contextWindow: 10000 });
  await h.events.turn_end({ message: { role: "assistant", usage: usage() } }, h.ctx);
  assert.equal(await h.events.tool_result({ toolName: "read" }, h.ctx), undefined);
  const recText = await h.execute({ action: "recall", id: "big1" });
  assert.match(recText, /X{50}/);
});

test("guided, auto and manual deliveries share one context read and reclaimable scan", async (t) => {
  const delivery = async (config, usage, cold = false) => {
    const h = await host(t, { config });
    let scans = 0;
    const bigText = "X".repeat(40000);
    const block = {
      type: "text",
      get text() {
        scans++;
        return bigText;
      },
    };
    h.branch.push({
      id: "r4",
      type: "message",
      message: { role: "toolResult", toolCallId: "big1", toolName: "read", content: [block] },
    });
    h.observe();
    if (cold) {
      await h.prep(["base"]);
      h.ctx.model = { ...model, id: "other-model" };
      await h.prep(["base"]);
    }
    let reads = 0;
    h.ctx.getContextUsage = () => {
      reads++;
      return usage;
    };
    scans = 0;
    const out = await h.events.tool_result({ toolName: "read" }, h.ctx);
    return { h, out, reads: () => reads, scans: () => scans };
  };
  const pressure = { percent: 80, tokens: 8000, contextWindow: 10000 };
  for (const config of [{ agents: "main=guided" }, { agents: "main=balanced" }]) {
    const { h, out, reads, scans } = await delivery(config, pressure);
    assert.equal(reads(), 1);
    assert.equal(scans(), 1);
    assert.equal(out.additionalContext.split("Reclaimable≈").length, 2);
    assert(!out.additionalContext.includes("[Freehand context]"));
    const sibling = await h.events.tool_result({ toolName: "bash" }, h.ctx);
    assert.equal(sibling.additionalContext, out.additionalContext);
    assert.equal(reads(), 1);
    assert.equal(scans(), 1);
  }
  const manual = await delivery({ customPresets: "fx=balanced+telemetry:manual", agents: "main=fx" }, pressure);
  assert.equal(manual.reads(), 1);
  assert.equal(manual.scans(), 1);
  assert.match(manual.out.additionalContext, /\[Freehand context\]/);
  assert(!manual.out.additionalContext.includes("Reclaimable≈"));
  assert(!manual.out.additionalContext.includes("Candidates:"));
  const coldGuided = await delivery(
    { agents: "main=guided" },
    { percent: 10, tokens: 1000, contextWindow: 10000 },
    true,
  );
  assert.equal(coldGuided.reads(), 1);
  assert.equal(coldGuided.scans(), 1);
  assert.match(coldGuided.out.additionalContext, /cold cache after model switch/);
  assert(!coldGuided.out.additionalContext.includes("[Freehand context]"));
});

test("cleanup opportunity episodes dedup per backlog, survive read-only calls and failed drops, and reopen after resolution", async (t) => {
  const h = await host(t, {
    config: {
      customPresets: "fx=native+contextReminders:off+telemetry:adaptive+pressureThreshold:50",
      agents: "main=fx",
    },
  });
  h.observe();
  h.ctx.getContextUsage = () => ({ percent: 20, tokens: 2000, contextWindow: 10000 });
  const pulseReads = h.branchReads;
  const quiet = await h.execute({ action: "pulse" });
  assert.equal(h.branchReads, pulseReads);
  assert.match(quiet, /Estimates\/partial ledger\./);
  assert(!quiet.includes("Candidates:"));
  assert(!quiet.includes('freehand_context(action="inspect")'));
  let p = j(await h.run("perf"));
  assert.equal(p.counters.actions.pulse, 1);
  assert(p.usageSummary.reclaimableChars > 0 && p.usageSummary.reclaimableChars < 2000);
  assert.equal(p.usageSummary.missedOpportunities, 0);
  assert.equal(p.usageSummary.cleanupOpportunityOpen, false);
  h.branch.push({ id: "r4", type: "message", message: result("huge", "read", "Z".repeat(6000)) });
  h.observe();
  h.ctx.getContextUsage = () => ({ percent: 62, tokens: 6200, contextWindow: 10000 });
  const turnReads = h.branchReads;
  await h.turn();
  assert.equal(h.branchReads, turnReads);
  const perfReads = h.branchReads;
  p = j(await h.run("perf"));
  assert.equal(h.branchReads, perfReads);
  assert.equal(p.counters.peakContextPercent, 62);
  assert(p.counters.peakReclaimableChars >= 6000);
  assert.equal(p.usageSummary.missedOpportunities, 1);
  assert.equal(p.usageSummary.cleanupOpportunityOpen, true);
  const repeatReads = h.branchReads;
  await h.turn();
  h.events.auto_compaction_start({}, h.ctx);
  assert.equal(h.branchReads, repeatReads);
  p = j(await h.run("perf"));
  assert.equal(p.usageSummary.missedOpportunities, 1);
  assert.equal(p.usageSummary.cleanupOpportunityOpen, true);
  assert.match(await h.execute({ action: "drop", ids: ["missing"] }), /not eligible/);
  p = j(await h.run("perf"));
  assert.equal(p.usageSummary.missedOpportunities, 1);
  assert.equal(p.usageSummary.cleanupOpportunityOpen, true);
  assert(p.usageSummary.reclaimableChars >= 6000);
  assert.match(await h.execute({ action: "drop", ids: ["huge"] }), /Dropped 1/);
  p = j(await h.run("perf"));
  assert(p.usageSummary.reclaimableChars < 2000);
  const closeReads = h.branchReads;
  await h.turn();
  assert.equal(h.branchReads, closeReads);
  p = j(await h.run("perf"));
  assert.equal(p.usageSummary.missedOpportunities, 1);
  assert.equal(p.usageSummary.cleanupOpportunityOpen, false);
  h.branch.push({ id: "r5", type: "message", message: result("fresh", "bash", "Q".repeat(7000)) });
  h.observe();
  const secondReads = h.branchReads;
  await h.turn();
  assert.equal(h.branchReads, secondReads);
  p = j(await h.run("perf"));
  assert.equal(p.usageSummary.missedOpportunities, 2);
  assert.equal(p.usageSummary.cleanupOpportunityOpen, true);
  assert(p.usageSummary.totalCalls >= 3);
  assert(p.usageSummary.reclaimableChars >= 7000);
});

test("paused context editing exposes no candidates and emits no adaptive pulse or missed episode", async (t) => {
  const h = await host(t, {
    config: {
      customPresets: "fx=native+contextReminders:off+telemetry:adaptive+pressureThreshold:50",
      agents: "main=fx",
    },
  });
  await h.run("edits pause");
  h.branch.push({ id: "r4", type: "message", message: result("huge", "read", "Z".repeat(6000)) });
  h.observe();
  h.ctx.getContextUsage = () => ({ percent: 80, tokens: 8000, contextWindow: 10000 });
  assert.equal(await h.events.tool_result({ toolName: "read" }, h.ctx), undefined);
  const pulse = await h.execute({ action: "pulse" });
  assert.match(pulse, /Estimates\/partial ledger\./);
  assert(!pulse.includes("Reclaimable≈"));
  assert(!pulse.includes("Candidates:"));
  assert(!pulse.includes('freehand_context(action="inspect")'));
  const insp = j(await h.execute({ action: "inspect" }));
  assert.equal(insp.contextEdits.mode, "paused");
  assert.deepEqual(insp.reclaimable, {
    eligibleCount: 0,
    reclaimableChars: 0,
    reclaimableTokens: 0,
    tailTokens: null,
    top: [],
    economics: null,
  });
  await h.turn();
  h.events.auto_compaction_start({}, h.ctx);
  const p = j(await h.run("perf"));
  assert.equal(p.usageSummary.reclaimableChars, 0);
  assert.equal(p.usageSummary.missedOpportunities, 0);
  assert.equal(p.usageSummary.cleanupOpportunityOpen, false);
});

test("cold-only cleanup episode counts once at low pressure and compaction does not duplicate it", async (t) => {
  const h = await host(t, {
    config: {
      customPresets: "fx=native+contextReminders:off+telemetry:adaptive+pressureThreshold:60",
      agents: "main=fx",
    },
  });
  h.branch.push(
    { id: "r4", type: "message", message: result("big1", "read", "X".repeat(5000)) },
    { id: "r5", type: "message", message: result("big2", "bash", "Y".repeat(4500)) },
  );
  h.observe();
  h.ctx.getContextUsage = () => ({ percent: 10, tokens: 1000, contextWindow: 10000 });
  await h.prep(["base"]);
  h.ctx.model = { ...model, id: "other-model" };
  await h.prep(["base"]);
  const reads = h.branchReads;
  await h.turn();
  h.events.auto_compaction_start({}, h.ctx);
  assert.equal(h.branchReads, reads);
  const p = j(await h.run("perf"));
  assert.equal(p.counters.peakContextPercent, 10);
  assert(p.counters.peakReclaimableChars >= 8000);
  assert.equal(p.usageSummary.missedOpportunities, 1);
  assert.equal(p.usageSummary.cleanupOpportunityOpen, true);
});

test("turning off cues does not turn off adaptive telemetry", async (t) => {
  const h = await host(t, {
    config: {
      customPresets: "fx=native+contextReminders:off+telemetry:adaptive+cues:off+pressureThreshold:50",
      agents: "main=fx",
    },
  });
  h.branch.push({ id: "r4", type: "message", message: result("huge", "read", "Z".repeat(6000)) });
  h.observe();
  h.ctx.getContextUsage = () => ({ percent: 80, tokens: 8000, contextWindow: 10000 });
  const { additionalContext } = await h.events.tool_result({ toolName: "read" }, h.ctx);
  assert.match(additionalContext, /^\[FH pulse\]/);
  assert.doesNotMatch(additionalContext, /Review:|Candidates:/);
});
