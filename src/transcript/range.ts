import { isResult, textOnly } from "../context.ts";
import { sha256Hex } from "../fs-utils.ts";
import { adoptChanges, branchFacts, visibleAt } from "./adopt.ts";
import type { BranchFacts } from "./adopt.ts";
import { hasSignature, imageCount, isPositionalGroup, protectedAssistant, roleFor } from "./locate.ts";
import type {
  AdoptResult,
  Located,
  TranscriptChanges,
  TranscriptDoc,
  TranscriptEntry,
  TranscriptNoteChange,
  TranscriptScope,
} from "./model.ts";
import { indexPreviousDoc, rejected, transcriptPreflight, validId } from "./plan.ts";

type TranscriptRangeOptions = {
  lastDoc: TranscriptDoc;
  scope: TranscriptScope;
  branch: readonly unknown[];
  edits: Map<string, string>;
  firstGroup: string;
  lastGroup: string;
  summary: string;
};

// Replaces an inclusive run of whole, complete groups with one reversible note.
// The groups are omitted, the note keeps their ordinal place, and nothing else
// (existing notes, raw messages, native rows) is rewritten.
export function prepareTranscriptRange(opts: TranscriptRangeOptions): AdoptResult {
  const { lastDoc, scope, branch, edits } = opts;
  const preflight = transcriptPreflight(lastDoc, scope);
  if (preflight) return { status: "rejected", reason: preflight, journal: [] };
  const facts = branchFacts(branch);
  return adoptChanges(planGroupRange(opts, facts), lastDoc, branch, edits, facts);
}

// Branch entries that never reach the provider context; a range may span them.
const CONTEXT_INERT_BRANCH_TYPES: Record<string, true> = {
  custom: true,
  label: true,
  model_change: true,
  thinking_level_change: true,
  session_info: true,
};

// Image, non-text and provider-private content cannot become summary text: the
// provider still needs it, or the summary would re-expose private data.
function unsummarizable(message: Record<string, unknown>): string | null {
  if (message.providerPayload != null) return "carries provider-private payload";
  for (const key of Object.keys(message)) {
    if (key !== "content" && /signature|thinking/i.test(key) && message[key] != null)
      return "carries signed or thinking data";
  }
  if (imageCount(message) > 0) return "contains an image";
  const content = message.content;
  if (typeof content === "string") return null;
  if (!Array.isArray(content)) return "has no content array";
  const blocks: unknown[] = content;
  for (const block of blocks) {
    if (!block || typeof block !== "object") return "has a malformed content block";
    const type = "type" in block ? block.type : undefined;
    if (type === "text") continue;
    if (message.role === "assistant" && type === "toolCall") continue;
    if (type === "thinking" || type === "redactedThinking" || hasSignature(block))
      return "carries signed or thinking data";
    return `contains a non-text ${String(type)} block`;
  }
  return null;
}

function planGroupRange(opts: TranscriptRangeOptions, facts: BranchFacts): TranscriptChanges {
  const { lastDoc, branch, edits, firstGroup, lastGroup, summary } = opts;
  if (!validId(firstGroup) || !validId(lastGroup)) return rejected("Range bounds must be non-empty group ids.");
  if (isPositionalGroup(firstGroup) || isPositionalGroup(lastGroup))
    return rejected(
      "A positional group has no stable id (the host added it without a session entry), so it cannot be summarized.",
    );
  if (typeof summary !== "string" || !summary.trim().length) return rejected("The summary is empty.");
  const text = summary.trim();
  const indexed = indexPreviousDoc(lastDoc);
  if (typeof indexed === "string") return rejected(indexed);

  // Positions in the previous document. A group is whole only when its entries
  // form one unbroken run: a note or another entry between them breaks it.
  const entries = lastDoc.entries;
  const positionOf = new Map<string, number>();
  const spans = new Map<string, { first: number; last: number; contiguous: boolean }>();
  entries.forEach((entry, index) => {
    if (entry.role === "note") return;
    positionOf.set(entry.id, index);
    const span = spans.get(entry.group);
    if (!span) {
      spans.set(entry.group, { first: index, last: index, contiguous: true });
      return;
    }
    if (index !== span.last + 1) span.contiguous = false;
    span.last = index;
  });
  const head = spans.get(firstGroup);
  const tail = spans.get(lastGroup);
  if (!head || !tail) {
    const missing = head ? lastGroup : firstGroup;
    return rejected(
      facts.byGroup.has(missing)
        ? `Group ${missing} is already omitted from the previous transcript; rebuild it.`
        : `Unknown group ${missing}.`,
    );
  }
  if (!head.contiguous || !tail.contiguous)
    return rejected("Range bounds must be whole groups; a note or other entry splits one of them.");
  const start = head.first;
  const end = tail.last;
  if (start > end) return rejected(`The range is reversed: ${firstGroup} comes after ${lastGroup}.`);

  // The span may hold no note, and every group inside it must lie wholly inside it.
  const groups: string[] = [];
  const members = new Map<string, TranscriptEntry[]>();
  for (let index = start; index <= end; index++) {
    const entry = entries[index]!;
    if (entry.role === "note")
      return rejected("An existing note sits inside the range; move or remove it before summarizing.");
    const list = members.get(entry.group);
    if (list) list.push(entry);
    else {
      members.set(entry.group, [entry]);
      groups.push(entry.group);
    }
  }
  for (const group of groups) {
    const span = spans.get(group)!;
    if (isPositionalGroup(group)) return rejected(`Positional group ${group} cannot be summarized.`);
    if (!span.contiguous || span.first < start || span.last > end)
      return rejected(`Group ${group} extends beyond the range; a range must contain whole groups.`);
  }

  // The live branch must still hold each group exactly as the previous document shows it.
  const omitted = new Set(facts.structural.omitGroups);
  const rowsByGroup = new Map<string, Located[]>();
  const rangeRows: Located[] = [];
  let chars = 0;
  for (const group of groups) {
    if (omitted.has(group))
      return rejected(`Group ${group} is already omitted on the current branch; rebuild the transcript.`);
    const docEntries = members.get(group)!;
    const rows = facts.byGroup.get(group) ?? [];
    const byId = new Map<string, Located>();
    for (const row of rows) byId.set(row.entryId, row);
    if (rows.length !== docEntries.length || byId.size !== rows.length)
      return rejected(`Group ${group} changed since the transcript was built; rebuild it.`);
    const ordered: Located[] = [];
    for (const entry of docEntries) {
      const row = byId.get(entry.id);
      if (!row || row.group !== group || visibleAt(row, edits, facts.structural) !== entry.text)
        return rejected(`Entry ${entry.id} changed since the transcript was built; rebuild it.`);
      ordered.push(row);
      chars += (entry.text ?? "").length;
    }
    rowsByGroup.set(group, ordered);
    rangeRows.push(...ordered);
  }
  for (const row of rangeRows) {
    if (!row.entry || row.realId === null)
      return rejected(`Entry ${row.entryId} has no stable session entry; it cannot be summarized.`);
    const role = roleFor(row.message);
    if (!role) return rejected(`Entry ${row.entryId} is not a transcript message; it cannot be summarized.`);
    const problem = unsummarizable(row.message);
    if (problem) return rejected(`Entry ${row.entryId} ${problem}; it cannot be summarized.`);
    if (role === "assistant" && protectedAssistant(row.message))
      return rejected(
        `Assistant entry ${row.entryId} carries signed reasoning or provider data; it cannot be summarized.`,
      );
    if (role === "toolResult" && !textOnly(row.message))
      return rejected(`Tool result ${row.entryId} is not text-only; it cannot be summarized.`);
  }

  // Each call is answered exactly once inside its own group, and each result
  // belongs to a call in that same group.
  for (const group of groups) {
    const rows = rowsByGroup.get(group)!;
    const calls = new Map<string, { count: number; index: number }>();
    for (const row of rows) {
      const message = row.message;
      if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (block?.type !== "toolCall" || typeof block.id !== "string" || !block.id.length) continue;
        const call = calls.get(block.id);
        if (call) call.count++;
        else calls.set(block.id, { count: 1, index: row.index });
      }
    }
    const answers = new Map<string, number>();
    for (const row of rows) {
      if (!isResult(row.message)) continue;
      const id = row.message.toolCallId;
      const call = calls.get(id);
      if (!call)
        return rejected(
          `Tool result ${id} is orphaned: its call is not in the same group, so it cannot be summarized.`,
        );
      if (call.index > row.index) return rejected(`Tool result ${id} precedes its call; it cannot be summarized.`);
      answers.set(id, (answers.get(id) ?? 0) + 1);
    }
    for (const [id, call] of calls) {
      if (call.count !== 1)
        return rejected(`Tool call ${id} is duplicated; duplicate tool pairs cannot be summarized.`);
      if ((answers.get(id) ?? 0) !== 1)
        return rejected(
          `Tool call ${id} needs exactly one result in its group; partial, dangling or duplicate pairs cannot be summarized.`,
        );
    }
  }

  // The latest user turn and everything after it form the active turn.
  let latest: Located | null = null;
  for (let index = facts.rows.length - 1; index >= 0 && !latest; index--) {
    const row = facts.rows[index]!;
    if (!isResult(row.message) && row.message?.role === "user") latest = row;
  }
  if (!latest) return rejected("No user turn anchors the active turn, so no range can be summarized safely.");
  for (const row of rangeRows) {
    if (row.index >= latest.index)
      return rejected(`Entry ${row.entryId} belongs to the current user turn; the active turn cannot be summarized.`);
  }

  // Only range members, already-omitted messages and inert branch records may
  // sit between the range's first and last row; anything else would be crossed.
  const byBranch = new Map<number, Located>();
  for (const row of facts.rows) if (row.entry) byBranch.set(row.entry.index, row);
  const inRange = new Set<Located>(rangeRows);
  let low = Infinity;
  let high = -1;
  for (const row of rangeRows) {
    const at = row.entry!.index;
    if (at < low) low = at;
    if (at > high) high = at;
  }
  for (let at = low; at <= high; at++) {
    const item = branch[at];
    if (!item || typeof item !== "object") continue;
    const type = "type" in item ? item.type : undefined;
    if (type === "message") {
      const message = "message" in item ? item.message : undefined;
      if (!message || typeof message !== "object") continue;
      const row = byBranch.get(at);
      if (!row)
        return rejected(
          "A host message sits inside the range, so the range is not contiguous; it cannot be summarized.",
        );
      if (inRange.has(row) || omitted.has(row.group)) continue;
      return rejected(`Entry ${row.entryId} sits inside the range but is not part of it; it cannot be summarized.`);
    }
    if (typeof type === "string" && CONTEXT_INERT_BRANCH_TYPES[type] === true) continue;
    return rejected(`A native ${String(type)} row sits inside the range; native summaries cannot be crossed.`);
  }

  if (text.length >= chars) return rejected("The summary must be shorter than the range it replaces.");

  // Existing notes keep their anchors. None may sit inside the range, and each
  // live anchor must still agree with the previous document, so nothing is
  // re-anchored silently.
  const stale = "Notes changed since the transcript was built; rebuild it.";
  const derived = indexed.notes.notes;
  const stateNotes = facts.structural.notes;
  if (derived.length !== stateNotes.length) return rejected(stale);
  const stateById = new Map(stateNotes.map((note) => [note.id, note] as const));
  for (const note of derived) {
    const state = note.id ? stateById.get(note.id) : undefined;
    if (!note.id || !state || state.text !== note.text) return rejected(stale);
    const anchorAt = note.afterId === null ? -1 : (positionOf.get(note.afterId) ?? -1);
    if (anchorAt >= start && anchorAt <= end)
      return rejected(`Existing note ${note.id} is anchored inside the range; summarizing it would move the note.`);
    const liveAt = state.afterId === null ? -1 : (positionOf.get(state.afterId) ?? spans.get(state.afterId)?.last);
    if (liveAt !== undefined && liveAt !== anchorAt)
      return rejected(`Existing note ${note.id} moved since the transcript was built; rebuild it.`);
  }

  // The summary takes the range's ordinal place: it follows the last entry before
  // the range, or opens the transcript when nothing real precedes the range.
  let afterId: string | null = null;
  for (let index = start - 1; index >= 0; index--) {
    if (entries[index]!.role !== "note") {
      afterId = entries[index]!.id;
      break;
    }
  }
  const taken = new Set<string>([
    ...positionOf.keys(),
    ...derived.map((note) => note.id ?? ""),
    ...stateNotes.map((note) => note.id),
  ]);
  let id = `note:${sha256Hex(`range\u0000${afterId ?? ""}\u0000${groups.join("\u0001")}\u0000${text}`).slice(0, 16)}`;
  for (let attempt = 1; taken.has(id); attempt++)
    id = `note:${sha256Hex(`range\u0000${id}\u0000${attempt}`).slice(0, 16)}`;
  // Existing notes are restated exactly as the live branch holds them (same
  // anchors, same order), so the journal changes nothing about them; the new
  // note is appended and therefore lands after any note sharing its anchor.
  const notes: TranscriptNoteChange[] = [
    ...stateNotes.map((note) => ({ id: note.id, afterId: note.afterId, text: note.text })),
    { id, afterId, text },
  ];
  return {
    status: "changed",
    toolEdits: [],
    omitGroups: groups,
    restoreGroups: [],
    notes,
    textEdits: [],
    assistantEdits: [],
    noteDrops: [],
    notesChanged: true,
  };
}
