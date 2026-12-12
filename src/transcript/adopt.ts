import { BATCH_ENTRY } from "../common.ts";
import type { Edit } from "../common.ts";
import { isResult, markerFor, textOf, textOnly } from "../context.ts";
import { statMatches } from "./file.ts";
import { branchMessageList, locateMessages, messageParts, protectedAssistant, roleFor } from "./locate.ts";
import { TRANSCRIPT_ENTRY } from "./model.ts";
import type {
  AdoptResult,
  Located,
  StructuralState,
  TranscriptChanges,
  TranscriptDoc,
  TranscriptEntry,
  TranscriptJournalEntry,
  TranscriptScope,
} from "./model.ts";
import { planTranscriptText, readTranscriptChanges } from "./plan.ts";
import { readStructural } from "./structural.ts";

export type BranchFacts = {
  structural: StructuralState;
  rows: Located[];
  byId: Map<string, Located>;
  byGroup: Map<string, Located[]>;
  byTool: Map<string, Located[]>;
};

export function branchFacts(branch: readonly any[]): BranchFacts {
  const structural = readStructural(branch);
  const messages = branchMessageList(branch);
  const rows = locateMessages(messages, branch);
  const byId = new Map<string, Located>();
  const byGroup = new Map<string, Located[]>();
  const byTool = new Map<string, Located[]>();
  for (const row of rows) {
    if (row.realId && !byId.has(row.realId)) byId.set(row.realId, row);
    const group = byGroup.get(row.group) ?? [];
    group.push(row);
    byGroup.set(row.group, group);
    if (isResult(row.message)) {
      const list = byTool.get(row.message.toolCallId) ?? [];
      list.push(row);
      byTool.set(row.message.toolCallId, list);
    }
  }
  return { structural, rows, byId, byGroup, byTool };
}

export function visibleAt(row: Located, edits: Map<string, string>, structural: StructuralState): string {
  if (isResult(row.message)) return edits.get(row.message.toolCallId) ?? textOf(row.message);
  const edit = structural.textEdits.find((item) => item.id === row.entryId);
  return edit?.replacement ?? messageParts(row.message).text;
}

export function adoptTranscript(opts: {
  path: string;
  lastDoc: TranscriptDoc;
  scope: TranscriptScope;
  branch: readonly unknown[];
  edits: Map<string, string>;
  writtenStat?: { size: number; mtimeMs: number };
}): AdoptResult {
  const { path, lastDoc, scope, branch, edits, writtenStat } = opts;
  // Stat fast path: when size and mtimeMs still match the plugin's own last
  // write, the file is exactly that write; skip read+parse+hash.
  if (writtenStat && statMatches(path, writtenStat)) return { status: "unchanged", journal: [] };
  return adoptChanges(readTranscriptChanges(path, lastDoc, scope), lastDoc, branch, edits);
}

// The one planner every adopter uses (file, in-memory draft, range summary). It
// checks a planned change set against the live branch and returns the forward
// journal together with its exact inverse.
export function adoptChanges(
  changes: TranscriptChanges,
  lastDoc: TranscriptDoc,
  branch: readonly unknown[],
  edits: Map<string, string>,
  known?: BranchFacts,
): AdoptResult {
  const skipped = changes.ignored?.length ? { ignored: changes.ignored } : {};
  if (changes.status !== "changed")
    return { status: changes.status, ...(changes.reason ? { reason: changes.reason } : {}), ...skipped, journal: [] };

  const facts = known ?? branchFacts(branch);
  const lastById = new Map<string, TranscriptEntry>();
  for (const entry of lastDoc.entries) if (entry.role !== "note") lastById.set(entry.id, entry);

  for (const edit of changes.toolEdits) {
    const rows = (facts.byTool.get(edit.id) ?? []).filter((row) => isResult(row.message));
    if (rows.length !== 1)
      return {
        status: "rejected",
        reason: `Tool result ${edit.id} is missing or ambiguous on the current branch.`,
        journal: [],
      };
    const row = rows[0]!;
    if (!textOnly(row.message))
      return { status: "rejected", reason: `Tool result ${edit.id} is not text-only.`, journal: [] };
    const before = lastById.get(edit.id);
    if (!before || before.role !== "toolResult")
      return {
        status: "rejected",
        reason: `Tool result ${edit.id} is not present in the previous transcript.`,
        journal: [],
      };
    const current = visibleAt(row, edits, facts.structural);
    if (current !== before.text)
      return {
        status: "rejected",
        reason: `Tool result ${edit.id} changed since the transcript was built; rebuild it.`,
        journal: [],
      };
    if (edit.replacement !== null) {
      const marker = markerFor(edit.id);
      const journalCompatible = edit.replacement === marker || edit.replacement.startsWith(`${marker}\n`);
      if (!journalCompatible || edit.replacement.length >= current.length)
        return {
          status: "rejected",
          reason: `Tool result ${edit.id} does not have a shorter marker-prefixed replacement.`,
          journal: [],
        };
    }
  }

  for (const edit of changes.textEdits ?? []) {
    const row = facts.byId.get(edit.id);
    if (!row)
      return {
        status: "rejected",
        reason: `Entry ${edit.id} is missing or ambiguous on the current branch.`,
        journal: [],
      };
    const role = roleFor(row.message);
    if (role !== "user" && role !== "assistant")
      return { status: "rejected", reason: `Entry ${edit.id} is not a user or assistant message.`, journal: [] };
    if (role === "assistant" && protectedAssistant(row.message))
      return { status: "rejected", reason: `Assistant entry ${edit.id} carries thinking/signature data.`, journal: [] };
    const before = lastById.get(edit.id);
    if (!before || before.text === null || edit.replacement.length >= before.text.length)
      return { status: "rejected", reason: `Entry ${edit.id} must be shortened.`, journal: [] };
    const current = visibleAt(row, edits, facts.structural);
    if (current !== before.text)
      return {
        status: "rejected",
        reason: `Entry ${edit.id} changed since the transcript was built; rebuild it.`,
        journal: [],
      };
  }

  for (const group of changes.omitGroups) {
    if (!facts.byGroup.has(group) && !lastDoc.entries.some((entry) => entry.group === group))
      return { status: "rejected", reason: `Unknown group ${group}.`, journal: [] };
  }
  for (const group of changes.restoreGroups) {
    const rows = facts.byGroup.get(group);
    if (!rows?.length)
      return {
        status: "rejected",
        reason: `Cannot restore group ${group}: it is no longer on the current branch.`,
        journal: [],
      };
  }

  const knownAnchors = new Set<string>();
  for (const row of facts.rows) {
    knownAnchors.add(row.entryId);
    knownAnchors.add(row.group);
  }
  if (lastDoc.entries.some((entry) => entry.role === "note" && entry.id))
    for (const entry of lastDoc.entries) if (entry.role === "note") knownAnchors.add(entry.id);
  for (const note of changes.notes) {
    if (note.afterId !== null && !knownAnchors.has(note.afterId))
      return { status: "rejected", reason: `Note anchor ${note.afterId} is not on the current branch.`, journal: [] };
  }

  const journal: TranscriptJournalEntry[] = [];
  if (changes.toolEdits.length) {
    journal.push({
      entryType: BATCH_ENTRY,
      payload: { edits: changes.toolEdits.map(({ id, replacement }): Edit => ({ id, replacement })) },
    });
  }
  const payload: Record<string, unknown> = {};
  if (changes.omitGroups.length) payload.omitGroups = changes.omitGroups;
  if (changes.restoreGroups.length) payload.restoreGroups = changes.restoreGroups;
  if (changes.notesChanged) {
    const notes: Record<string, unknown>[] = changes.notes.map((note) => ({
      ...(note.id ? { id: note.id } : {}),
      afterId: note.afterId,
      text: note.text,
    }));
    for (const id of changes.noteDrops ?? []) notes.push({ id, afterId: null, text: null });
    payload.notes = notes;
  }
  if (changes.textEdits?.length) payload.textEdits = changes.textEdits;
  if (Object.keys(payload).length) journal.push({ entryType: TRANSCRIPT_ENTRY, payload });
  if (!journal.length) return { status: "unchanged", ...skipped, journal };

  // The inverse restores the exact visible state before this adoption. Note
  // changes drop every current note and re-add the previous ordered set.
  const revert: TranscriptJournalEntry[] = [];
  if (changes.toolEdits.length) {
    const edits: Edit[] = changes.toolEdits.map(({ id }) => {
      const before = lastById.get(id);
      const marker = markerFor(id);
      const replacement =
        typeof before?.text === "string" && (before.text === marker || before.text.startsWith(`${marker}\n`))
          ? before.text
          : null;
      return { id, replacement };
    });
    revert.push({ entryType: BATCH_ENTRY, payload: { edits } });
  }
  const undo: Record<string, unknown> = {};
  if (changes.omitGroups.length) undo.restoreGroups = changes.omitGroups;
  if (changes.restoreGroups.length) undo.omitGroups = changes.restoreGroups;
  if (changes.notesChanged) {
    const notes: Record<string, unknown>[] = [];
    for (const note of changes.notes) if (note.id) notes.push({ id: note.id, afterId: null, text: null });
    for (const note of facts.structural.notes) notes.push({ id: note.id, afterId: note.afterId, text: note.text });
    undo.notes = notes;
  }
  if (changes.textEdits?.length) {
    undo.textEdits = changes.textEdits.map((edit) => {
      const previous = facts.structural.textEdits.find((item) => item.id === edit.id);
      return { id: edit.id, replacement: previous ? previous.replacement : null };
    });
  }
  if (Object.keys(undo).length) revert.push({ entryType: TRANSCRIPT_ENTRY, payload: undo });
  return { status: "changed", ...skipped, journal, changes, revert };
}

// In-memory drafts and range summaries use the file path's parser and planner
// (adoptChanges) and its overlay, so one set of rules judges every adoption.

export function prepareTranscriptEdit(opts: {
  text: string;
  lastDoc: TranscriptDoc;
  scope: TranscriptScope;
  branch: readonly unknown[];
  edits: Map<string, string>;
}): AdoptResult {
  const { text, lastDoc, scope, branch, edits } = opts;
  return adoptChanges(planTranscriptText(text, lastDoc, scope), lastDoc, branch, edits);
}
