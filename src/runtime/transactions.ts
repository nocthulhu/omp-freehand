import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { measureContextEdit, latestRecordedRequest } from "../resources.ts";
import type { ContextEditMeasurement, RecordedRequest } from "../resources.ts";
import { notifyUI } from "../ui.ts";
import type { State } from "../common.ts";
import { isResult, isDroppableResult, readEdits, ASSISTANT_ID } from "../context.ts";
import { readStructural, applyStructural } from "../transcript.ts";
import type { AdoptResult } from "../transcript.ts";
import {
  stageTranscriptTransaction,
  settleTranscriptTransaction,
  transcriptRecovery,
  rollbackTranscriptTransaction,
  releaseRollbackEmission,
} from "../transcript-journal.ts";
import type { BaseRuntime, HookCtx } from "./context.ts";

export function createTransactions(R: BaseRuntime) {
  const pi = R.pi;
  const isMainAgent = R.isMainAgent;
  const rt = R.rt;
  // ---- Freehand transcript transactions, measurements, and recovery -------
  // One native session owns every transaction. A transaction is one branch
  // entry carrying both the forward overlay and its exact inverse.
  function transactionOwner(ctx: HookCtx): string | undefined {
    const id = ctx?.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.length ? id : undefined;
  }
  function branchContext(ctx: HookCtx): unknown[] {
    return buildSessionContext(ctx.sessionManager.getBranch(), undefined, undefined, { model: ctx.model }).messages;
  }
  function refreshRawAfterCompaction(s: State, ctx: HookCtx) {
    const r = rt(s);
    r.raw = branchContext(ctx);
    r.written = undefined;
  }
  // Never project from an already-projected array: before and after must
  // differ only by the overlay. The host's branch journal includes history
  // that is no longer in the context after compaction or a reset boundary.
  function rawMessagesFor(s: State, ctx: HookCtx): unknown[] {
    const r = rt(s);
    if (Array.isArray(r.raw)) return r.raw.slice();
    if (Array.isArray(r.written)) return r.written.slice();
    return branchContext(ctx);
  }
  // One tool-result overlay helper for the context hook and for measurements.
  function applyToolOverlay(
    input: readonly unknown[],
    edits: Map<string, string>,
    ambiguous?: ReadonlySet<string>,
  ): readonly unknown[] {
    if (!edits.size) return input;
    return input.map((m) => {
      if (
        !isResult(m) ||
        ASSISTANT_ID.test(m.toolCallId) ||
        !isDroppableResult(m) ||
        !edits.has(m.toolCallId) ||
        ambiguous?.has(m.toolCallId)
      )
        return m;
      return { ...m, content: [{ type: "text" as const, text: edits.get(m.toolCallId)! }] };
    });
  }
  function projectVisible(
    raw: readonly unknown[],
    branch: readonly unknown[],
    edits: Map<string, string>,
    ambiguous?: ReadonlySet<string>,
  ): readonly unknown[] {
    return applyToolOverlay(applyStructural(raw.slice(), branch, readStructural(branch)), edits, ambiguous);
  }
  function measureTransaction(
    s: State,
    ctx: HookCtx,
    raw: readonly unknown[],
    beforeBranch: readonly unknown[],
    afterBranch: readonly unknown[],
    editsBefore: Map<string, string>,
    editsAfter: Map<string, string>,
    source: string,
    id?: string,
  ): ContextEditMeasurement & { transactionId?: string; source?: string; at?: number } {
    const before = projectVisible(raw, beforeBranch, editsBefore, s.ambiguousIds);
    const after = projectVisible(raw, afterBranch, editsAfter, s.ambiguousIds);
    return {
      projection: measureContextEdit(before, after),
      beforeRequest: latestRecordedRequest(ctx),
      ...(id ? { transactionId: id } : {}),
      source,
      at: Date.now(),
    };
  }
  // Stage one transaction, measure it against the same raw messages under the
  // pre/post overlays, then append exactly one durable entry. Nothing is written
  // before the measurement succeeds.
  async function stageAndAppendTransaction(
    s: State,
    ctx: HookCtx,
    res: Pick<AdoptResult, "journal" | "revert">,
    raw: readonly unknown[],
    source: string,
  ): Promise<{
    id: string;
    measurement: ContextEditMeasurement & { transactionId?: string; source?: string; at?: number };
  }> {
    const owner = transactionOwner(ctx);
    if (!owner) throw new Error("Native session identity is unavailable; no transaction was recorded.");
    const beforeBranch = ctx.sessionManager.getBranch();
    const editsBefore = readEdits(beforeBranch);
    const tx = stageTranscriptTransaction(owner, res);
    const afterBranch = [...beforeBranch, { type: "custom", customType: tx.entry.entryType, data: tx.entry.payload }];
    const measurement = measureTransaction(
      s,
      ctx,
      raw,
      beforeBranch,
      afterBranch,
      editsBefore,
      readEdits(afterBranch),
      source,
      tx.id,
    );
    await pi.appendEntry(tx.entry.entryType, tx.entry.payload);
    const r = rt(s);
    r.pendingTransaction = { owner, id: tx.id };
    r.lastMeasurement = measurement;
    return { id: tx.id, measurement };
  }
  // Positive native evidence only: a later tool result or a successful assistant
  // response. Settling is a status marker and never changes the visible overlay.
  async function settleTransaction(s: State, ctx: HookCtx): Promise<boolean> {
    const r = rt(s);
    const pending = r.pendingTransaction;
    if (!pending) return false;
    const owner = transactionOwner(ctx);
    if (owner !== pending.owner) {
      r.pendingTransaction = undefined;
      return false;
    }
    let recovery;
    try {
      recovery = transcriptRecovery(ctx.sessionManager.getBranch(), pending.owner);
    } catch {
      return false;
    }
    if (!recovery || recovery.id !== pending.id || recovery.status !== "pending") {
      r.pendingTransaction = undefined;
      return false;
    }
    try {
      const entry = settleTranscriptTransaction(pending.owner, pending.id);
      await pi.appendEntry(entry.entryType, entry.payload);
      r.pendingTransaction = undefined;
      return true;
    } catch (e) {
      r.status = `transcript transaction settle failed: ${String(e)}`;
      r.pendingTransaction = undefined;
      return false;
    }
  }
  // Only the one latest exact same-session pending transaction may be undone
  // automatically. No Freehand retry follows a provider rejection.
  async function rollbackLatestTransaction(s: State, ctx: HookCtx, reason: string): Promise<boolean> {
    const r = rt(s);
    const pending = r.pendingTransaction;
    if (!pending) return false;
    const owner = transactionOwner(ctx);
    if (owner !== pending.owner) {
      r.pendingTransaction = undefined;
      return false;
    }
    let recovery;
    try {
      recovery = transcriptRecovery(ctx.sessionManager.getBranch(), pending.owner);
    } catch {
      return false;
    }
    if (!recovery || recovery.id !== pending.id || recovery.status !== "pending") {
      r.pendingTransaction = undefined;
      return false;
    }
    const entry = rollbackTranscriptTransaction(pending.owner, recovery);
    if (!entry) {
      r.pendingTransaction = undefined;
      r.status = "transcript transaction rollback unavailable; review /freehand transcript rollback";
      return false;
    }
    try {
      await pi.appendEntry(entry.entryType, entry.payload);
      r.pendingTransaction = undefined;
      r.deferred = false;
      r.status = `transcript edit reverted: provider rejected the request (${reason})`;
      return true;
    } catch (e) {
      releaseRollbackEmission(pending.owner, recovery.id);
      r.status = `transcript edit revert failed: ${String(e)}`;
      return false;
    }
  }
  // afterRequest is set only once a later assistant response is actually
  // recorded on the active branch. The before response is never substituted.
  function refreshMeasurement(s: State, ctx: HookCtx) {
    const measurement = rt(s).lastMeasurement;
    if (!measurement || measurement.afterRequest) return;
    const latest: RecordedRequest = latestRecordedRequest(ctx);
    if (latest.status !== "recorded" || !latest.entryId) return;
    const before = measurement.beforeRequest;
    if (before?.status === "recorded" && before.entryId !== null && before.entryId === latest.entryId) return;
    if (before?.status === "unavailable") return;
    measurement.afterRequest = latest;
  }
  // Resume/start: read persisted transactions but never roll one back. Pending
  // or review-only edits are reported for an explicit user decision.
  function reviewRecoveredTransaction(s: State, ctx: HookCtx) {
    const r = rt(s);
    if (r.recoveryChecked) return;
    r.recoveryChecked = true;
    if (!isMainAgent(ctx)) return;
    const owner = transactionOwner(ctx);
    if (!owner) return;
    let recovery;
    try {
      recovery = transcriptRecovery(ctx.sessionManager.getBranch(), owner);
    } catch {
      return;
    }
    if (!recovery) return;
    if (recovery.status === "pending")
      notifyUI(
        ctx,
        `Freehand: transcript transaction ${recovery.id} is persisted but unproven. No automatic rollback was performed. Review it with /freehand transcript rollback.`,
        "warning",
      );
    else if (recovery.status === "review-only")
      notifyUI(
        ctx,
        `Freehand: transcript transaction ${recovery.id} is review-only (${recovery.reason ?? "not reversible here"}). No automatic change was made; review the branch before using /freehand transcript rollback.`,
        "warning",
      );
  }
  return {
    transactionOwner,
    refreshRawAfterCompaction,
    rawMessagesFor,
    applyToolOverlay,
    projectVisible,
    measureTransaction,
    stageAndAppendTransaction,
    settleTransaction,
    rollbackLatestTransaction,
    refreshMeasurement,
    reviewRecoveredTransaction,
  };
}
