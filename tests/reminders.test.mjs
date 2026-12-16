import assert from "node:assert/strict";
import test from "node:test";
import {
  createFreehandReminderState,
  resetFreehandReminderState,
  observeFreehandAssistantMessage,
  claimFreehandReminders,
  freehandProgressDue,
  freehandContextReminderText,
} from "../src/reminders.ts";
import { assessCleanupEconomics } from "../src/context-economics.ts";

const settings = (over = {}) => ({
  progressUpdates: "on",
  progressSilentTurns: 3,
  progressSilentSeconds: 60,
  progressMaxReminders: 2,
  contextReminders: "off",
  contextReminderInterval: 2,
  contextReminderRepeat: 0,
  ...over,
});
const SILENT = { visible: false, toolRound: true };
const VISIBLE = { visible: true, toolRound: false };

test("progress due by silent count with fake times, rearm and cap", () => {
  const st = createFreehandReminderState(0);
  const cfg = settings();
  observeFreehandAssistantMessage(st, SILENT, 1000);
  observeFreehandAssistantMessage(st, { visible: false, toolRound: false }, 2000);
  assert.equal(freehandProgressDue(st, cfg, 3000), false);
  observeFreehandAssistantMessage(st, SILENT, 4000);
  assert.equal(freehandProgressDue(st, cfg, 5000), true);
  assert.deepEqual(claimFreehandReminders(st, cfg, { nowMs: 6000, batchKey: "b1" }), {
    progress: true,
    context: false,
  });
  assert.equal(
    claimFreehandReminders(st, cfg, { nowMs: 7000, batchKey: "b1" }),
    undefined,
    "same batch cannot claim twice",
  );
  assert.equal(freehandProgressDue(st, cfg, 8000), false, "re-armed: streak restarted");
  observeFreehandAssistantMessage(st, SILENT, 9000);
  observeFreehandAssistantMessage(st, SILENT, 10000);
  observeFreehandAssistantMessage(st, SILENT, 11000);
  assert.equal(
    claimFreehandReminders(st, cfg, { nowMs: 12000, batchKey: "b2" })?.progress,
    true,
    "second streak reminder",
  );
  observeFreehandAssistantMessage(st, SILENT, 13000);
  observeFreehandAssistantMessage(st, SILENT, 14000);
  observeFreehandAssistantMessage(st, SILENT, 15000);
  assert.equal(freehandProgressDue(st, cfg, 16000), false, "cap suppresses further reminders");
  assert.equal(claimFreehandReminders(st, cfg, { nowMs: 16000, batchKey: "b3" }), undefined);
  observeFreehandAssistantMessage(st, VISIBLE, 17000);
  observeFreehandAssistantMessage(st, SILENT, 18000);
  observeFreehandAssistantMessage(st, SILENT, 19000);
  observeFreehandAssistantMessage(st, SILENT, 20000);
  assert.equal(
    claimFreehandReminders(st, cfg, { nowMs: 21000, batchKey: "b4" })?.progress,
    true,
    "visible text re-arms the cap",
  );
});

test("progress due by elapsed silent time requires one silent response", () => {
  const st = createFreehandReminderState(0);
  const cfg = settings({ progressSilentTurns: 99, progressSilentSeconds: 60 });
  assert.equal(freehandProgressDue(st, cfg, 120_000), false, "no silent response yet");
  observeFreehandAssistantMessage(st, SILENT, 10_000);
  assert.equal(freehandProgressDue(st, cfg, 59_000), false);
  assert.equal(freehandProgressDue(st, cfg, 70_000), true);
});

test("periodic context counts assistant tool rounds as supplied by the caller", () => {
  const st = createFreehandReminderState(0);
  const cfg = settings({ progressUpdates: "off", contextReminders: "periodic", contextReminderInterval: 2 });
  observeFreehandAssistantMessage(st, SILENT, 1000);
  assert.equal(claimFreehandReminders(st, cfg, { nowMs: 2000, batchKey: "p1" }), undefined);
  observeFreehandAssistantMessage(st, SILENT, 3000);
  assert.deepEqual(claimFreehandReminders(st, cfg, { nowMs: 4000, batchKey: "p2" }), {
    progress: false,
    context: true,
  });
  assert.equal(st.toolRoundsSinceContext, 0, "delivery consumes the round count");
});

test("paused rounds (caller passes toolRound false) never accrue for periodic context", () => {
  const st = createFreehandReminderState(0);
  const cfg = settings({ progressUpdates: "off", contextReminders: "periodic", contextReminderInterval: 1 });
  for (let i = 0; i < 5; i++) observeFreehandAssistantMessage(st, { visible: false, toolRound: false }, 1000 + i);
  assert.equal(st.toolRoundsSinceContext, 0);
  assert.equal(claimFreehandReminders(st, cfg, { nowMs: 9000, batchKey: "paused" }), undefined);
});

test("paused context does not stop progress counting or visible-text resets", () => {
  const st = createFreehandReminderState(0);
  const cfg = settings({ progressSilentTurns: 2 });
  observeFreehandAssistantMessage(st, { visible: false, toolRound: false }, 1000);
  observeFreehandAssistantMessage(st, { visible: false, toolRound: false }, 2000);
  assert.equal(claimFreehandReminders(st, cfg, { nowMs: 3000, batchKey: "pp" })?.progress, true);
  observeFreehandAssistantMessage(st, { visible: true, toolRound: false }, 4000);
  assert.equal(st.silentResponses, 0);
});

test("adaptive context fires once per stable alert key and re-arms when the alert clears", () => {
  const st = createFreehandReminderState(0);
  const cfg = settings({ progressUpdates: "off", contextReminders: "adaptive" });
  assert.equal(claimFreehandReminders(st, cfg, { nowMs: 1000, batchKey: "a0", adaptiveAlertKey: null }), undefined);
  assert.equal(
    claimFreehandReminders(st, cfg, { nowMs: 2000, batchKey: "a1", adaptiveAlertKey: "pressure:x:1" })?.context,
    true,
  );
  assert.equal(
    claimFreehandReminders(st, cfg, { nowMs: 3000, batchKey: "a2", adaptiveAlertKey: "pressure:x:1" }),
    undefined,
    "same alert key does not repeat",
  );
  assert.equal(
    claimFreehandReminders(st, cfg, { nowMs: 4000, batchKey: "a3", adaptiveAlertKey: "pressure:x:2" })?.context,
    true,
    "size bucket change is a new alert",
  );
  assert.equal(claimFreehandReminders(st, cfg, { nowMs: 5000, batchKey: "a4", adaptiveAlertKey: null }), undefined);
  assert.equal(
    claimFreehandReminders(st, cfg, { nowMs: 6000, batchKey: "a5", adaptiveAlertKey: "pressure:x:2" })?.context,
    true,
    "cleared alert re-arms",
  );
});

test("actionable cleanup hint in the same batch satisfies the periodic interval without deferring it", () => {
  const st = createFreehandReminderState(0);
  const cfg = settings({ progressUpdates: "off", contextReminders: "periodic", contextReminderInterval: 1 });
  observeFreehandAssistantMessage(st, SILENT, 1000);
  assert.deepEqual(claimFreehandReminders(st, cfg, { nowMs: 2000, batchKey: "h1", hasActionableCleanupHint: true }), {
    progress: false,
    context: false,
  });
  assert.equal(
    st.toolRoundsSinceContext,
    0,
    "interval consumed by the simultaneous hint, not carried to the next batch",
  );
  assert.equal(claimFreehandReminders(st, cfg, { nowMs: 3000, batchKey: "h2" }), undefined);
});

test("a batch with no actionable hint still gets the periodic reminder", () => {
  const st = createFreehandReminderState(0);
  const cfg = settings({ progressUpdates: "off", contextReminders: "periodic", contextReminderInterval: 1 });
  observeFreehandAssistantMessage(st, SILENT, 1000);
  assert.equal(claimFreehandReminders(st, cfg, { nowMs: 2000, batchKey: "n1" })?.context, true);
});

test("resets are scoped: progress, context, all", () => {
  const st = createFreehandReminderState(0);
  observeFreehandAssistantMessage(st, SILENT, 1000);
  resetFreehandReminderState(st, "progress", 5000);
  assert.equal(st.silentResponses, 0);
  assert.equal(st.toolRoundsSinceContext, 1, "progress reset leaves periodic rounds");
  resetFreehandReminderState(st, "context");
  assert.equal(st.toolRoundsSinceContext, 0);
  resetFreehandReminderState(st, "all", 9000);
  assert.equal(st.silentSinceMs, 9000);
  assert.equal(st.lastBatchKey, null);
});

test("off modes never claim", () => {
  const st = createFreehandReminderState(0);
  const cfg = settings({ progressUpdates: "off", contextReminders: "off" });
  observeFreehandAssistantMessage(st, SILENT, 1000);
  observeFreehandAssistantMessage(st, SILENT, 2000);
  observeFreehandAssistantMessage(st, SILENT, 3000);
  assert.equal(
    claimFreehandReminders(st, cfg, { nowMs: 4000, batchKey: "z1", adaptiveAlertKey: "pressure:x:1" }),
    undefined,
  );
});

test("adaptive repeats count only tool rounds since the last actionable cleanup hint", () => {
  const st = createFreehandReminderState();
  const cfg = settings({ progressUpdates: "off", contextReminders: "adaptive", contextReminderRepeat: 3 });
  let batch = 0;
  const step = (key = "paid", hint = false, reply = SILENT) => {
    observeFreehandAssistantMessage(st, reply, ++batch);
    return claimFreehandReminders(st, cfg, {
      nowMs: batch,
      batchKey: String(batch),
      adaptiveAlertKey: key,
      hasActionableCleanupHint: hint,
    })?.context;
  };
  assert.equal(step(), true);
  assert.equal(step(), undefined);
  assert.equal(step("paid", false, VISIBLE), undefined);
  assert.equal(step(), undefined);
  assert.equal(step(), true);
  assert.equal(step(), undefined);
  assert.equal(step("paid", true), undefined);
  assert.equal(step(), undefined);
  assert.equal(step(), undefined);
  assert.equal(step("paid", true), false);
  assert.equal(step(), undefined);
  assert.equal(step("pressure"), true);
  for (let i = 0; i < 5; i++) assert.equal(step(null), undefined);
  assert.equal(step("pressure"), true);
});

test("zero disables adaptive repeats, not first alerts or changes", () => {
  const st = createFreehandReminderState();
  const cfg = settings({ progressUpdates: "off", contextReminders: "adaptive", contextReminderRepeat: 0 });
  for (let i = 0; i < 132; i++) {
    observeFreehandAssistantMessage(st, SILENT, i);
    assert.equal(
      claimFreehandReminders(st, cfg, { nowMs: i, batchKey: String(i), adaptiveAlertKey: i === 131 ? "cold" : "paid" })
        ?.context,
      i === 0 || i === 131 ? true : undefined,
    );
  }
});
test("command invocation style uses freehand_context inspect wording for adaptive and periodic reminders", () => {
  const economics = assessCleanupEconomics({ removedTokens: 5_000, tailTokens: 10_000 });
  assert.equal(
    freehandContextReminderText("periodic", "tool", true, { invocationStyle: "command" }),
    "[Freehand context] Periodic check. Optional: review freehand_context inspect. Trim only stale output; preserve constraints and useful evidence.",
  );
  assert.equal(
    freehandContextReminderText("adaptive", "tool", true, { invocationStyle: "command" }),
    "[Freehand context] Large prior outputs. Optional: review freehand_context inspect. Trim only stale output; preserve constraints and useful evidence.",
  );
  assert.match(
    freehandContextReminderText("adaptive", "tool", true, { economics, invocationStyle: "command" }),
    /Review freehand_context inspect and drop or shorten stale results in one batch/,
  );
});

test('default tool invocation style keeps freehand_context(action="inspect") wording', () => {
  const economics = assessCleanupEconomics({ removedTokens: 5_000, tailTokens: 10_000 });
  assert.equal(
    freehandContextReminderText("periodic", "tool", true),
    '[Freehand context] Periodic check. Optional: review freehand_context(action="inspect"). Trim only stale output; preserve constraints and useful evidence.',
  );
  assert.equal(
    freehandContextReminderText("adaptive", "tool", true),
    '[Freehand context] Large prior outputs. Optional: review freehand_context(action="inspect"). Trim only stale output; preserve constraints and useful evidence.',
  );
  assert.match(
    freehandContextReminderText("adaptive", "tool", true, { economics }),
    /Review freehand_context\(action="inspect"\) and drop or shorten stale results in one batch/,
  );
});

test("periodic context reminder resets its partial interval when a pulse already gave an actionable hint", () => {
  const state = createFreehandReminderState(0);
  const settings = {
    progressReminders: "off",
    progressReminderSeconds: 180,
    progressReminderResponses: 3,
    progressReminderMaxStreak: 3,
    contextReminders: "periodic",
    contextReminderInterval: 4,
    contextReminderRepeat: 0,
  };
  state.toolRoundsSinceContext = 2;
  const mid = claimFreehandReminders(state, settings, {
    nowMs: 1_000,
    hasActionableCleanupHint: true,
  });
  assert.equal(mid, undefined);
  assert.equal(state.toolRoundsSinceContext, 0);
});
