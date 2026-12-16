import assert from "node:assert/strict";
import test from "node:test";
import {
  adaptiveCleanupAlertKey,
  adaptiveCleanupThreshold,
  assessCleanupEconomics,
  CACHE_LONG_WARM_MS,
  CACHE_WARM_MS,
  cacheIsCold,
  cachePrices,
  cacheWarmWindowMs,
  countRecordedRequests,
  expectedRemainingRequests,
  MAX_HORIZON_REQUESTS,
  paybackPhrase,
  textTokens,
} from "../src/context-economics.ts";
import { formatCount, formatMoney, formatTokenCount } from "../src/format.ts";
import { freehandContextReminderText } from "../src/reminders.ts";

// Opus-class catalog prices, $ per million tokens.
const OPUS = { input: 5, cacheRead: 0.5, cacheWrite: 6.25 };
const near = (actual, expected, tolerance = 1e-4) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not within ${tolerance} of ${expected}`);

test("worked example: Opus-class prices, 259k stale tokens with a 329k tail", () => {
  const e = assessCleanupEconomics({
    removedTokens: 259_000,
    tailTokens: 329_000,
    cost: OPUS,
    cold: false,
    requestsSoFar: null,
  });
  near(e.carryPerRequest, 0.1295);
  near(e.rebuildOnce, 1.89175);
  near(e.breakEvenRequests, 14.61, 0.01);
  assert.equal(e.priceSource, "model");
  assert.equal(e.expectedRemainingRequests, 10, "unknown request count uses the ten-request floor");
  assert.equal(e.pays, false, "a 14.6-request payback is beyond a ten-request horizon");
  assert.equal(e.reason, "not-yet");

  const established = assessCleanupEconomics({
    removedTokens: 259_000,
    tailTokens: 329_000,
    cost: OPUS,
    requestsSoFar: 1300,
  });
  assert.equal(established.expectedRemainingRequests, 100);
  assert.equal(established.pays, true);
  assert.equal(established.reason, "pays-back");
});

test("defaults when the model has no cost: relative units and breakEven = 11.5 * T / R", () => {
  const e = assessCleanupEconomics({ removedTokens: 5_000, tailTokens: 10_000, cost: undefined });
  assert.equal(e.priceSource, "default");
  assert.deepEqual([e.prices.input, e.prices.cacheRead, e.prices.cacheWrite], [1, 0.1, 1.25]);
  near(e.breakEvenRequests, (11.5 * 10_000) / 5_000, 1e-9);
});

test("no write premium: a missing cacheWrite prices the rebuild at the input price", () => {
  const cost = { input: 2, cacheRead: 0.2 };
  const prices = cachePrices(cost);
  assert.equal(prices.source, "model");
  assert.equal(prices.cacheWrite, 2);
  near(prices.ratio, 0.1, 1e-12);
  const e = assessCleanupEconomics({ removedTokens: 100_000, tailTokens: 100_000, cost });
  near(e.rebuildOnce, (100_000 * (2 - 0.2)) / 1_000_000, 1e-12);
  near(e.carryPerRequest, (100_000 * 0.2) / 1_000_000, 1e-12);
  near(e.breakEvenRequests, 9, 1e-9);
});

test("cold cache: the rebuild is free and cleanup pays at once", () => {
  const e = assessCleanupEconomics({
    removedTokens: 259_000,
    tailTokens: 329_000,
    cost: OPUS,
    cold: true,
    requestsSoFar: 0,
  });
  assert.equal(e.rebuildOnce, 0);
  assert.equal(e.breakEvenRequests, 0);
  assert.equal(e.pays, true);
  assert.equal(e.reason, "cold-cache");
  assert.equal(paybackPhrase(e), "pays at once");
});

test("cacheRead of zero: stale tokens cost nothing to keep, so a warm rebuild never repays", () => {
  const e = assessCleanupEconomics({
    removedTokens: 100_000,
    tailTokens: 100_000,
    cost: { input: 5, cacheRead: 0, cacheWrite: 6.25 },
    requestsSoFar: 1_000_000,
  });
  assert.equal(e.carryPerRequest, 0);
  assert.equal(e.breakEvenRequests, Infinity);
  assert.equal(e.pays, false);
  assert.equal(paybackPhrase(e), "per-request savings never repay the cache rebuild at these prices");
});

test("nothing removed: no saving, and a warm rebuild never pays", () => {
  const e = assessCleanupEconomics({ removedTokens: 0, tailTokens: 50_000, cost: OPUS, requestsSoFar: 500 });
  assert.equal(e.carryPerRequest, 0);
  assert.equal(e.breakEvenRequests, Infinity);
  assert.equal(e.pays, false);
  const empty = assessCleanupEconomics({ removedTokens: 0, tailTokens: 0, cost: OPUS });
  assert.equal(empty.breakEvenRequests, 0, "nothing removed and nothing to rebuild");
});

test("pressure, a small tail and payback each make cleanup pay; pressure wins the reason", () => {
  const pressure = assessCleanupEconomics({
    removedTokens: 10_000,
    tailTokens: 90_000,
    pressure: 80,
    pressureThreshold: 60,
  });
  assert.equal(pressure.pays, true);
  assert.equal(pressure.reason, "pressure");
  const noPressureRule = assessCleanupEconomics({
    removedTokens: 10_000,
    tailTokens: 90_000,
    pressure: 80,
    pressureThreshold: 0,
  });
  assert.equal(noPressureRule.pays, false, "a zero threshold disables the pressure rule");

  const small = assessCleanupEconomics({ removedTokens: 1_000, tailTokens: 8_192 });
  assert.equal(small.pays, true);
  assert.equal(small.reason, "tail-small");
  const justOver = assessCleanupEconomics({ removedTokens: 1_000, tailTokens: 8_193 });
  assert.equal(justOver.pays, false);
  assert.equal(justOver.reason, "not-yet");

  const both = assessCleanupEconomics({
    removedTokens: 10_000,
    tailTokens: 4_000,
    pressure: 70,
    pressureThreshold: 60,
  });
  assert.equal(both.reason, "pressure");
});

test("append-only caching defers warm cleanups until the cache is cold or under pressure", () => {
  const paying = assessCleanupEconomics({ removedTokens: 10_000, tailTokens: 10_000, cost: OPUS, requestsSoFar: 1000 });
  assert.equal(paying.pays, true);
  assert.equal(paying.reason, "pays-back");
  const deferred = assessCleanupEconomics({
    removedTokens: 10_000,
    tailTokens: 10_000,
    cost: OPUS,
    requestsSoFar: 1000,
    appendOnly: true,
  });
  assert.equal(deferred.pays, false);
  assert.equal(deferred.reason, "not-yet");
  const small = assessCleanupEconomics({ removedTokens: 1_000, tailTokens: 8_192, appendOnly: true });
  assert.equal(small.pays, false, "tail-small is also deferred");
  assert.equal(small.reason, "not-yet");
  const cold = assessCleanupEconomics({
    removedTokens: 10_000,
    tailTokens: 10_000,
    cost: OPUS,
    cold: true,
    appendOnly: true,
  });
  assert.equal(cold.pays, true);
  assert.equal(cold.reason, "cold-cache");
  const pressure = assessCleanupEconomics({
    removedTokens: 10_000,
    tailTokens: 10_000,
    cost: OPUS,
    pressure: 80,
    pressureThreshold: 60,
    appendOnly: true,
  });
  assert.equal(pressure.pays, true);
  assert.equal(pressure.reason, "pressure");
});

test("cachePrices sanitizes invalid fields and falls back per field", () => {
  const sanitized = cachePrices({ input: 4, cacheRead: -1, cacheWrite: Number.NaN });
  assert.deepEqual(
    [sanitized.input, sanitized.cacheRead, sanitized.cacheWrite, sanitized.source],
    [4, 0.4, 4, "model"],
  );
  const zeroWrite = cachePrices({ input: 4, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(
    [zeroWrite.cacheRead, zeroWrite.cacheWrite],
    [0, 4],
    "zero cacheRead is valid; zero cacheWrite is not",
  );
  for (const cost of [null, undefined, {}, { input: 0 }, { input: "x" }, { input: Number.POSITIVE_INFINITY }]) {
    assert.equal(cachePrices(cost).source, "default");
  }
});

test("warm cache means the same model within five minutes; anything unknown is cold", () => {
  const warm = { model: "a/m", lastModel: "a/m", lastRequestAt: 0 };
  assert.equal(cacheIsCold({ ...warm, now: 5 * 60 * 1000 }), false, "exactly five minutes is still warm");
  assert.equal(cacheIsCold({ ...warm, now: 5 * 60 * 1000 + 1 }), true);
  assert.equal(cacheIsCold({ ...warm, lastModel: "b/m", now: 1 }), true, "model switch is cold");
  assert.equal(cacheIsCold({ ...warm, lastRequestAt: undefined, now: 1 }), true);
  assert.equal(cacheIsCold({ ...warm, model: null, now: 1 }), true);
});

test("horizon: expected remaining requests are at least ten, track requests so far and cap at one hundred", () => {
  assert.equal(expectedRemainingRequests(undefined), 10);
  assert.equal(expectedRemainingRequests(3), 10);
  assert.equal(expectedRemainingRequests(1300), MAX_HORIZON_REQUESTS);
  assert.equal(expectedRemainingRequests(4576), 100);
  assert.equal(expectedRemainingRequests(-5), 10);
  assert.equal(expectedRemainingRequests(Number.NaN), 10);
});

test("cache warm window follows retention, keepalive and idle warming settings", () => {
  assert.equal(cacheWarmWindowMs(), CACHE_WARM_MS);
  assert.equal(cacheWarmWindowMs({ cacheRetention: "none" }), 0);
  assert.equal(cacheWarmWindowMs({ cacheRetention: "long" }), CACHE_LONG_WARM_MS);
  assert.equal(cacheWarmWindowMs({ cacheRetention: "short" }), CACHE_WARM_MS);
  assert.equal(cacheWarmWindowMs({ cacheRetention: "short", cacheWarming: "idle" }), CACHE_LONG_WARM_MS);
  assert.equal(cacheWarmWindowMs({ cacheWarming: "idle" }), CACHE_LONG_WARM_MS);
  assert.equal(
    cacheWarmWindowMs({ model: "anthropic/claude-sonnet", anthropicCacheKeepalive: true }),
    CACHE_LONG_WARM_MS,
  );
  assert.equal(
    cacheWarmWindowMs({ model: "openai/gpt", anthropicCacheKeepalive: true }),
    CACHE_WARM_MS,
    "keepalive only extends Anthropic models",
  );
  assert.equal(cacheWarmWindowMs({ model: "anthropic/claude-sonnet" }), CACHE_WARM_MS);
});

test("cacheIsCold honors a warm window override and treats a zero window as always cold", () => {
  const state = { model: "a/m", lastModel: "a/m", lastRequestAt: 0, now: 30 * 60 * 1000 };
  assert.equal(cacheIsCold(state), true);
  assert.equal(cacheIsCold({ ...state, warmWindowMs: CACHE_LONG_WARM_MS }), false);
  assert.equal(cacheIsCold({ ...state, warmWindowMs: 0 }), true);
});

test("token estimate is ceil(UTF-8 bytes / 4); empty text is zero", () => {
  assert.equal(textTokens(""), 0);
  assert.equal(textTokens(null), 0);
  assert.equal(textTokens("abcd"), 1);
  assert.equal(textTokens("abcde"), 2);
  assert.equal(textTokens("é".repeat(4)), 2, "four two-byte characters are eight bytes");
});

test("adaptive threshold: 8k tokens, or 2% of a larger window", () => {
  assert.equal(adaptiveCleanupThreshold(null), 8_000);
  assert.equal(adaptiveCleanupThreshold(100_000), 8_000);
  assert.equal(adaptiveCleanupThreshold(1_000_000), 20_000);
});

test("alert key changes on reason change, size doubling or pressure band, and never below threshold or when not paying", () => {
  const tail = (removedTokens, extra = {}) =>
    assessCleanupEconomics({ removedTokens, tailTokens: 0, cost: OPUS, ...extra });
  assert.equal(adaptiveCleanupAlertKey(tail(7_999)), null, "below the 8k floor");
  assert.equal(
    adaptiveCleanupAlertKey(tail(8_000)),
    "pays-back:12",
    "a zero tail repays at once, so payback outranks tail-small",
  );
  assert.equal(adaptiveCleanupAlertKey(tail(9_000)), adaptiveCleanupAlertKey(tail(15_000)), "same size class");
  assert.notEqual(
    adaptiveCleanupAlertKey(tail(16_383)),
    adaptiveCleanupAlertKey(tail(16_384)),
    "crossing 2^14 doubles the size class and re-fires",
  );
  assert.equal(
    adaptiveCleanupAlertKey(tail(15_000, { pressure: 80, pressureThreshold: 60 })),
    "pressure:13:8",
    "reason change re-fires",
  );
  assert.equal(adaptiveCleanupAlertKey(tail(15_000, { cold: true })), "cold-cache:13");
  const notPaying = assessCleanupEconomics({ removedTokens: 20_000, tailTokens: 100_000, cost: undefined });
  assert.equal(adaptiveCleanupAlertKey(notPaying), null);
  assert.equal(adaptiveCleanupAlertKey(tail(15_000), 1_000_000), null, "a 1M window raises the floor to 20k");
  assert.equal(adaptiveCleanupAlertKey(null), null);
});

test("countRecordedRequests counts assistant messages that carry a usage object", () => {
  const branch = [
    { type: "message", message: { role: "user" } },
    { type: "message", message: { role: "assistant", usage: {} } },
    { type: "message", message: { role: "assistant" } },
    { type: "custom" },
    { type: "message", message: { role: "assistant", usage: null } },
    { type: "message", message: { role: "assistant", usage: { input: 1 } } },
  ];
  assert.equal(countRecordedRequests(branch), 2);
  assert.equal(countRecordedRequests(null), null);
});

test("countRecordedRequests resets after the latest compaction or rollover boundary", () => {
  const assistant = (usage = {}) => ({ type: "message", message: { role: "assistant", usage } });
  assert.equal(countRecordedRequests([assistant(), assistant(), { type: "compaction" }, assistant()]), 1);
  assert.equal(
    countRecordedRequests([
      assistant(),
      { type: "branch_summary" },
      assistant(),
      { type: "context_rollover" },
      assistant(),
      assistant(),
    ]),
    2,
    "the latest boundary wins",
  );
  assert.equal(countRecordedRequests([assistant(), { type: "compaction" }, { type: "custom" }]), 0);
});

test("formatters: compact tokens, dollars, counts and payback phrases", () => {
  assert.equal(formatTokenCount(259_000), "259k");
  assert.equal(formatTokenCount(950), "950");
  assert.equal(formatTokenCount(1_300_000), "1.3M");
  assert.equal(formatTokenCount(9_995), "10k");
  assert.equal(formatMoney(1.89175), "$1.89");
  assert.equal(formatMoney(0.1295), "$0.13");
  assert.equal(formatMoney(0), "$0");
  assert.equal(formatMoney(0.00123), "$0.0012");
  assert.equal(formatMoney(0.00001), "<$0.0001");
  assert.equal(formatCount(1300), "1,300");
  const payback = (breakEvenRequests) => paybackPhrase({ breakEvenRequests });
  assert.equal(payback(14.6), "pays back after ≈15 requests");
  assert.equal(payback(1), "pays back after ≈1 request");
  assert.equal(payback(0), "pays at once");
});

test("adaptive reminder states the measured economics in dollars when prices are known", () => {
  const economics = assessCleanupEconomics({
    removedTokens: 259_000,
    tailTokens: 329_000,
    cost: OPUS,
    requestsSoFar: 1300,
  });
  const text = freehandContextReminderText("adaptive", "tool", true, {
    economics,
    contextTokens: 588_000,
    contextWindow: 1_000_000,
  });
  assert.equal(
    text,
    "[Freehand context] ≈259k tokens of stale output (44% of context) are re-read on every request: ≈$0.13/request. " +
      "Cleanup costs ≈$1.89 once (cache rebuild) and pays back after ≈15 requests; this session has made ≈1,300. " +
      'Review freehand_context(action="inspect") and drop or shorten stale results in one batch; keep constraints and evidence.',
  );
});

test("adaptive reminder with default prices names no dollar amounts", () => {
  const economics = assessCleanupEconomics({ removedTokens: 259_000, tailTokens: 329_000, requestsSoFar: 1300 });
  const text = freehandContextReminderText("adaptive", "tool", true, { economics, contextTokens: 588_000 });
  assert.match(text, /re-read on every request at typical cache prices\./);
  assert.match(text, /Cleanup costs a one-time cache rebuild and pays back after ≈\d+ requests/);
  assert.doesNotMatch(text, /\$/);
});

test("adaptive reminder: cold cache says cleanup needs no rebuild", () => {
  const economics = assessCleanupEconomics({ removedTokens: 259_000, tailTokens: 329_000, cost: OPUS, cold: true });
  const text = freehandContextReminderText("adaptive", "tool", true, { economics });
  assert.match(text, /Cache is cold now: cleanup needs no rebuild\./);
  assert.doesNotMatch(text, /pays back/);
});

test("adaptive reminder: pressure says cleanup also postpones compaction", () => {
  const economics = assessCleanupEconomics({
    removedTokens: 12_000,
    tailTokens: 300_000,
    cost: OPUS,
    pressure: 84.25,
    pressureThreshold: 60,
  });
  const text = freehandContextReminderText("adaptive", "tool", true, { economics });
  assert.match(text, /Pressure is at 84\.3%: cleanup also postpones compaction\./);
});

test("adaptive reminder: file access points to the transcript file", () => {
  const economics = assessCleanupEconomics({
    removedTokens: 259_000,
    tailTokens: 329_000,
    cost: OPUS,
    requestsSoFar: 1300,
  });
  const text = freehandContextReminderText("adaptive", "file", true, { economics });
  assert.match(
    text,
    /Review the transcript file and drop or shorten stale results there in one batch; keep constraints and evidence\.$/,
  );
  assert.doesNotMatch(text, /freehand_context\(action="inspect"\)/);
  const both = freehandContextReminderText("adaptive", "both", false, { economics });
  assert.match(both, /Review the transcript file/);
});

test("periodic and unmeasured reminders keep the generic wording", () => {
  const economics = assessCleanupEconomics({
    removedTokens: 259_000,
    tailTokens: 329_000,
    cost: OPUS,
    requestsSoFar: 1300,
  });
  assert.equal(
    freehandContextReminderText("periodic", "tool", true, { economics }),
    '[Freehand context] Periodic check. Optional: review freehand_context(action="inspect"). Trim only stale output; preserve constraints and useful evidence.',
  );
  assert.equal(
    freehandContextReminderText("adaptive", "tool", true, null),
    '[Freehand context] Large prior outputs. Optional: review freehand_context(action="inspect"). Trim only stale output; preserve constraints and useful evidence.',
  );
  assert.equal(
    freehandContextReminderText("adaptive", "file", true, undefined),
    "[Freehand context] Large prior outputs. Optional: review the transcript file. Trim only stale output; preserve constraints and useful evidence.",
  );
});

test("reminder without a known context size omits the share", () => {
  const economics = assessCleanupEconomics({
    removedTokens: 259_000,
    tailTokens: 329_000,
    cost: OPUS,
    requestsSoFar: 1300,
  });
  const text = freehandContextReminderText("adaptive", "tool", true, { economics });
  assert.match(
    text,
    /^\[Freehand context\] ≈259k tokens of stale output are re-read on every request: ≈\$0\.13\/request\./,
  );
});

test("adaptive pressure alerts escalate by ten-point bands", () => {
  const pressure = (value) => ({
    ...assessCleanupEconomics({
      removedTokens: 10_000,
      tailTokens: 100_000,
      pressure: value,
      pressureThreshold: 60,
      requestsSoFar: 0,
    }),
  });
  assert.equal(adaptiveCleanupAlertKey(pressure(60)), adaptiveCleanupAlertKey(pressure(69.9)));
  assert.notEqual(adaptiveCleanupAlertKey(pressure(69.9)), adaptiveCleanupAlertKey(pressure(70)));
  assert.equal(adaptiveCleanupAlertKey(pressure(100)), "pressure:13:9");
});

test("countRecordedRequests resets after reset_boundary", () => {
  const assistant = () => ({ type: "message", message: { role: "assistant", usage: { input: 100 } } });
  const branch = [assistant(), assistant(), { type: "reset_boundary" }, assistant()];
  assert.equal(countRecordedRequests(branch), 1);
});

test("tail-small never approves zero-removal or zero-cache-read non-repaying rebuilds", () => {
  const zeroRemoval = assessCleanupEconomics({ removedTokens: 0, tailTokens: 1_000, cost: OPUS });
  assert.equal(zeroRemoval.pays, false);
  assert.equal(zeroRemoval.reason, "not-yet");
  const zeroRead = assessCleanupEconomics({
    removedTokens: 1_000,
    tailTokens: 1_000,
    cost: { input: 5, cacheRead: 0, cacheWrite: 6.25 },
  });
  assert.equal(zeroRead.pays, false);
  assert.equal(zeroRead.reason, "not-yet");
});
