import { assessCleanupEconomics, cacheIsCold, cachePrices, textTokens } from "../context-economics.ts";
import type { CleanupEconomics } from "../context-economics.ts";
import type { TranscriptChanges, TranscriptDoc } from "./model.ts";

type CacheEditInputs = {
  doc: TranscriptDoc;
  changes: TranscriptChanges;
  model: string | null;
  lastModel: string | null;
  lastRequestAt: number | undefined;
  now: number;
  inputCost?: number | null;
  cacheReadCost?: number | null;
  cacheWriteCost?: number | null;
  /** Provider requests already made; sets the payback horizon. Unknown -> 10. */
  requestsSoFar?: number | null;
  /** Overrides the cache warm window for this decision. */
  warmWindowMs?: number | null;
  /** Treat cache edits as append-only context; skips breakage when not cold. */
  appendOnly?: boolean;
};
type CacheEditDecision = {
  apply: boolean;
  breakEvenCalls: number;
  tailTokens: number;
  removedTokens: number;
  suffixTokens: number;
  cold: boolean;
  ratio: number;
  reason: "cold-cache" | "last-8k" | "break-even" | "deferred";
  expectedRemainingRequests: number;
  carryPerRequest: number;
  rebuildOnce: number;
  priceSource: CleanupEconomics["priceSource"];
  economics: CleanupEconomics;
};
// Estimate whether applying an adopted edit now pays for the cache break it
// causes, via the shared economics model in context-economics.ts: the
// remaining tail is re-written once, the removed tokens stop being re-read
// on every later request, and the edit applies when that pays back within
// the expected remaining requests (or the cache is cold / the tail tiny).
// No provider call or billing claim beyond the UTF-8/4 token estimate.
export function cacheEditDecision(input: CacheEditInputs): CacheEditDecision {
  const entries = input.doc.entries;
  const indexById = new Map<string, number>();
  const indexByGroup = new Map<string, number[]>();
  entries.forEach((entry, index) => {
    indexById.set(entry.id, index);
    const group = indexByGroup.get(entry.group);
    if (group) group.push(index);
    else indexByGroup.set(entry.group, [index]);
  });
  const indexes: number[] = [];
  for (const edit of input.changes.toolEdits) {
    const index = indexById.get(edit.id);
    if (index !== undefined) indexes.push(index);
  }
  for (const edit of input.changes.textEdits ?? []) {
    const index = indexById.get(edit.id);
    if (index !== undefined) indexes.push(index);
  }
  for (const group of input.changes.omitGroups) for (const index of indexByGroup.get(group) ?? []) indexes.push(index);
  // Restored content is not in the previous document; treat it as an early
  // change so a warm cache is not broken for a speculative restoration.
  if (input.changes.restoreGroups.length) indexes.push(0);
  if (input.changes.notesChanged) {
    const prevNotes: { id: string; afterId: string | null; text: string | null; index: number }[] = [];
    let lastReal: string | null = null;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry.role === "note") prevNotes.push({ id: entry.id, afterId: lastReal, text: entry.text, index: i });
      else lastReal = entry.id;
    }
    const nextById = new Map<string, { afterId: string | null; text: string; pos: number }>();
    input.changes.notes.forEach((note, pos) => {
      if (note.id) nextById.set(note.id, { afterId: note.afterId, text: note.text, pos });
    });
    let prevNextPos = -1;
    for (const prev of prevNotes) {
      const next = nextById.get(prev.id);
      if (!next || next.text !== prev.text || next.afterId !== prev.afterId || next.pos < prevNextPos) {
        indexes.push(prev.index);
      }
      if (next) prevNextPos = Math.max(prevNextPos, next.pos);
    }
    for (const note of input.changes.notes) {
      if (!note.id || indexById.has(note.id)) continue;
      const anchor = note.afterId === null ? -1 : indexById.get(note.afterId);
      indexes.push(anchor === undefined ? 0 : anchor + 1);
    }
  }
  const earliest = indexes.length ? Math.min(...indexes) : null;
  // Tokens this batch removes from each entry, capped at the entry's own
  // tokens. The tail T is what remains from the earliest edited entry onward once
  // those removals are subtracted: removed tokens are gone, not re-read, so
  // they must not inflate the cache-rebuild cost.
  const removedByIndex = new Map<number, number>();
  const removeFrom = (index: number, tokens: number) => {
    const original = textTokens(entries[index]?.text);
    removedByIndex.set(index, Math.min(original, (removedByIndex.get(index) ?? 0) + Math.max(0, tokens)));
  };
  for (const edit of input.changes.toolEdits) {
    const index = indexById.get(edit.id);
    if (index !== undefined) removeFrom(index, textTokens(entries[index]!.text) - textTokens(edit.replacement));
  }
  for (const edit of input.changes.textEdits ?? []) {
    const index = indexById.get(edit.id);
    if (index !== undefined) removeFrom(index, textTokens(entries[index]!.text) - textTokens(edit.replacement));
  }
  for (const group of input.changes.omitGroups)
    for (const index of indexByGroup.get(group) ?? []) removeFrom(index, textTokens(entries[index]!.text));
  if (input.changes.notesChanged) {
    const current = new Map(input.changes.notes.filter((note) => note.id).map((note) => [note.id!, note.text]));
    entries.forEach((entry, index) => {
      if (entry.role !== "note") return;
      const next = current.get(entry.id);
      if (next === undefined) removeFrom(index, textTokens(entry.text));
      else if (next !== entry.text) removeFrom(index, textTokens(entry.text) - textTokens(next));
    });
  }
  let removedTokens = 0;
  for (const tokens of removedByIndex.values()) removedTokens += tokens;
  let tailTokens = 0;
  let suffixTokens = 0;
  if (earliest === null) {
    for (const entry of entries) suffixTokens += textTokens(entry.text);
  } else {
    for (let index = earliest; index < entries.length; index++) {
      const tokens = textTokens(entries[index]!.text);
      suffixTokens += tokens;
      tailTokens += Math.max(0, tokens - (removedByIndex.get(index) ?? 0));
    }
  }
  const prices = cachePrices({
    input: input.inputCost,
    cacheRead: input.cacheReadCost,
    cacheWrite: input.cacheWriteCost,
  });
  const cold = cacheIsCold({
    model: input.model,
    lastModel: input.lastModel,
    lastRequestAt: input.lastRequestAt,
    now: input.now,
    warmWindowMs: input.warmWindowMs,
  });
  const economics = assessCleanupEconomics({
    removedTokens,
    tailTokens,
    prices,
    cold,
    requestsSoFar: input.requestsSoFar,
    appendOnly: input.appendOnly,
  });
  const reason: CacheEditDecision["reason"] =
    economics.reason === "cold-cache"
      ? "cold-cache"
      : economics.reason === "tail-small"
        ? "last-8k"
        : economics.reason === "not-yet"
          ? "deferred"
          : "break-even";
  return {
    apply: economics.pays,
    breakEvenCalls: economics.breakEvenRequests,
    tailTokens,
    removedTokens,
    suffixTokens,
    cold,
    ratio: prices.ratio,
    reason,
    expectedRemainingRequests: economics.expectedRemainingRequests,
    carryPerRequest: economics.carryPerRequest,
    rebuildOnce: economics.rebuildOnce,
    priceSource: economics.priceSource,
    economics,
  };
}
