// OMP-native Freehand reminders: passive progress nudges and context
// reminders, delivered by core.ts as tool_result additionalContext on the
// next request. This module is a pure, deterministic state machine: callers
// supply timestamps, batch keys, and already-extracted booleans (visible
// text present, tool round present). It never sees or retains assistant
// message content, schedules no work, and stores no process-global state.
import type { ResolvedReminderSettings } from "./settings.ts";
import { paybackPhrase } from "./context-economics.ts";
import { formatCount, formatMoney, formatTokenCount } from "./format.ts";
import type { CleanupEconomics } from "./context-economics.ts";

export type FreehandReminderState = {
  silentResponses: number;
  silentSinceMs: number | null;
  remindersThisStreak: number;
  toolRoundsSinceContext: number;
  lastBatchKey: string | null;
  lastContextAlertKey: string | null;
};
export function createFreehandReminderState(nowMs?: number): FreehandReminderState {
  return {
    silentResponses: 0,
    silentSinceMs: typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : null,
    remindersThisStreak: 0,
    toolRoundsSinceContext: 0,
    lastBatchKey: null,
    lastContextAlertKey: null,
  };
}
export type FreehandReminderResetScope = "all" | "progress" | "context";
export function resetFreehandReminderState(
  state: FreehandReminderState,
  scope: FreehandReminderResetScope,
  nowMs?: number,
): void {
  if (scope === "all" || scope === "progress") {
    state.silentResponses = 0;
    state.silentSinceMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : null;
    state.remindersThisStreak = 0;
  }
  if (scope === "all" || scope === "context") {
    state.toolRoundsSinceContext = 0;
    state.lastContextAlertKey = null;
  }
  if (scope === "all") state.lastBatchKey = null;
}
// `toolRound` must already account for pause: callers pass false while context
// edits are paused, so paused rounds never advance context intervals.
// Progress counting is independent of pause and always observes visible text.
export type FreehandAssistantReply = { visible: boolean; toolRound: boolean };
export function observeFreehandAssistantMessage(
  state: FreehandReminderState,
  reply: FreehandAssistantReply,
  nowMs: number,
): void {
  if (reply.visible) {
    state.silentResponses = 0;
    state.remindersThisStreak = 0;
    state.silentSinceMs = nowMs;
  } else {
    state.silentResponses++;
    if (state.silentSinceMs === null) state.silentSinceMs = nowMs;
  }
  if (reply.toolRound) state.toolRoundsSinceContext++;
}
export function freehandProgressDue(
  state: FreehandReminderState,
  settings: ResolvedReminderSettings,
  nowMs: number,
): boolean {
  if (settings.progressUpdates !== "on" || state.silentResponses < 1) return false;
  if (state.remindersThisStreak >= settings.progressMaxReminders) return false;
  if (state.silentResponses >= settings.progressSilentTurns) return true;
  return state.silentSinceMs !== null && nowMs - state.silentSinceMs >= settings.progressSilentSeconds * 1000;
}
export type FreehandReminderClaim = { progress: boolean; context: boolean };
export type FreehandReminderClaimOptions = {
  nowMs: number;
  batchKey?: string | null;
  // Stable key of the current adaptive cleanup (economic reason and size class),
  // or null when no adaptive cleanup is due right now.
  adaptiveAlertKey?: string | null;
  // True only when this batch already carries actionable cleanup guidance
  // (a pulse/footer telling the model what to review). That guidance
  // satisfies the context interval: the count is consumed, not deferred.
  hasActionableCleanupHint?: boolean;
};
export function claimFreehandReminders(
  state: FreehandReminderState,
  settings: ResolvedReminderSettings,
  options: FreehandReminderClaimOptions,
): FreehandReminderClaim | undefined {
  const batchKey = options.batchKey ?? null;
  if (batchKey !== null && state.lastBatchKey === batchKey) return undefined;
  const progress = freehandProgressDue(state, settings, options.nowMs);
  let contextDue = false;
  if (settings.contextReminders === "adaptive") {
    const alertKey = options.adaptiveAlertKey ?? null;
    const repeat = settings.contextReminderRepeat;
    contextDue =
      alertKey !== null &&
      (alertKey !== state.lastContextAlertKey || (repeat > 0 && state.toolRoundsSinceContext >= repeat));
    state.lastContextAlertKey = alertKey;
    // A pulse that already recommends cleanup starts a fresh interval too.
    if (options.hasActionableCleanupHint) state.toolRoundsSinceContext = 0;
  } else if (settings.contextReminders === "periodic") {
    contextDue = state.toolRoundsSinceContext >= Math.max(1, settings.contextReminderInterval);
    if (options.hasActionableCleanupHint) state.toolRoundsSinceContext = 0;
  }
  if (!progress && !contextDue) return undefined;
  // Only a delivered claim or a suppressed duplicate consumes this batch key.
  if (batchKey !== null) state.lastBatchKey = batchKey;
  if (progress) {
    state.remindersThisStreak++;
    state.silentResponses = 0;
    state.silentSinceMs = options.nowMs;
  }
  let context = false;
  if (contextDue) {
    state.toolRoundsSinceContext = 0;
    context = !options.hasActionableCleanupHint;
  }
  return { progress, context };
}
export function freehandProgressReminderText(): string {
  return "[Freehand progress] If there’s news, share one finding, plan change or blocker in the user's language with your next tool call. No private reasoning or filler. Continue working.";
}
export type FreehandContextReminderDetails = {
  economics?: CleanupEconomics | null;
  contextTokens?: number | null;
  contextWindow?: number | null;
  invocationStyle?: "tool" | "command";
};
// Periodic reminders keep their generic wording. An adaptive reminder states the
// measured cleanup economics; the generic wording covers only unmeasured cases.
export function freehandContextReminderText(
  kind: "adaptive" | "periodic",
  contextAccess: string | undefined,
  toolAvailable: boolean,
  details?: FreehandContextReminderDetails | null,
): string {
  const fileReview = contextAccess === "file" || (contextAccess === "both" && !toolAvailable);
  const isCommand = details?.invocationStyle === "command";
  const economics = kind === "adaptive" ? (details?.economics ?? null) : null;
  if (!economics) {
    const reason = kind === "adaptive" ? "Large prior outputs" : "Periodic check";
    const review = fileReview
      ? "review the transcript file"
      : toolAvailable
        ? isCommand
          ? "review freehand_context inspect"
          : 'review freehand_context(action="inspect")'
        : "review prior results";
    return `[Freehand context] ${reason}. Optional: ${review}. Trim only stale output; preserve constraints and useful evidence.`;
  }
  const priced = economics.priceSource === "model";
  const share = stalenessShare(economics.removedTokens, details);
  const carry = priced ? `: ≈${formatMoney(economics.carryPerRequest)}/request` : " at typical cache prices";
  const head = `[Freehand context] ≈${formatTokenCount(economics.removedTokens)} tokens of stale output${share} are re-read on every request${carry}.`;
  const review = fileReview
    ? "Review the transcript file and drop or shorten stale results there in one batch"
    : toolAvailable
      ? isCommand
        ? "Review freehand_context inspect and drop or shorten stale results in one batch"
        : 'Review freehand_context(action="inspect") and drop or shorten stale results in one batch'
      : "Review prior results and drop or shorten stale results in one batch";
  return `${head} ${economicsSentence(economics, priced)} ${review}; keep constraints and evidence.`;
}
function stalenessShare(removed: number, details?: FreehandContextReminderDetails | null): string {
  const context = details?.contextTokens;
  const window = details?.contextWindow;
  if (typeof context === "number" && Number.isFinite(context) && context > 0) {
    return ` (${Math.min(100, Math.round((100 * removed) / context))}% of context)`;
  }
  if (typeof window === "number" && Number.isFinite(window) && window > 0) {
    return ` (${Math.min(100, Math.round((100 * removed) / window))}% of window)`;
  }
  return "";
}
function economicsSentence(economics: CleanupEconomics, priced: boolean): string {
  if (economics.reason === "cold-cache") return "Cache is cold now: cleanup needs no rebuild.";
  const cost = priced ? `≈${formatMoney(economics.rebuildOnce)} once (cache rebuild)` : "a one-time cache rebuild";
  const requests = economics.requestsSoFar;
  const session = requests !== null && requests > 0 ? `; this session has made ≈${formatCount(requests)}` : "";
  const pressure =
    economics.reason === "pressure" && economics.pressure !== null
      ? ` Pressure is at ${economics.pressure.toFixed(1)}%: cleanup also postpones compaction.`
      : "";
  return `Cleanup costs ${cost} and ${paybackPhrase(economics)}${session}.${pressure}`;
}
