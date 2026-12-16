import { lstatSync, readFileSync } from "node:fs";

import { markerFor } from "../context.ts";
import { sha256Hex, stripBom } from "../fs-utils.ts";
import { byteSize } from "./file.ts";
import { docHash } from "./hashing.ts";
import { isPositionalGroup } from "./locate.ts";
import { KNOWN_GROUPS, MAX_ENTRIES, MAX_TRANSCRIPT_FILE_BYTES, TRANSCRIPT_VERSION } from "./model.ts";
import type {
  TranscriptChanges,
  TranscriptDoc,
  TranscriptEntry,
  TranscriptNoteChange,
  TranscriptScope,
  TranscriptTextEdit,
  TranscriptToolEdit,
} from "./model.ts";

export function rejected(reason: string): TranscriptChanges {
  return {
    status: "rejected",
    reason,
    toolEdits: [],
    omitGroups: [],
    restoreGroups: [],
    notes: [],
    textEdits: [],
    assistantEdits: [],
    noteDrops: [],
    notesChanged: false,
  };
}

export function validId(value: any): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\u0000\r\n]/.test(value);
}

type NoteAnchors = {
  notes: TranscriptNoteChange[];
  ids: string[];
  byId: Map<string, TranscriptNoteChange & { id: string }>;
};
function noteAnchors(entries: readonly any[]): NoteAnchors {
  const notes: TranscriptNoteChange[] = [];
  const ids: string[] = [];
  const byId = new Map<string, TranscriptNoteChange & { id: string }>();
  let lastReal: string | null = null;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.role === "note") {
      const id = typeof entry.id === "string" ? entry.id : "";
      const note = { ...(id ? { id } : {}), afterId: lastReal, text: typeof entry.text === "string" ? entry.text : "" };
      notes.push(note);
      if (id) {
        ids.push(id);
        byId.set(id, note as TranscriptNoteChange & { id: string });
      }
    } else if (validId(entry.id)) {
      lastReal = entry.id;
    }
  }
  return { notes, ids, byId };
}

function groupManifest(doc: any): Map<string, TranscriptEntry[]> | null {
  const manifest = doc?.[KNOWN_GROUPS];
  return manifest instanceof Map ? manifest : null;
}

function groupShapeRestorable(entries: TranscriptEntry[], group: string): string | null {
  if (!entries.length || !group.startsWith("g:")) return "restored group has no stable owner";
  const ownerId = group.slice(2);
  const ownerIndex = entries.findIndex((entry) => entry.id === ownerId);
  if (ownerIndex < 0) return "restored group is missing its owner entry";
  const owner = entries[ownerIndex]!;
  if (ownerIndex !== 0) return "restored group owner must precede its results";
  if (owner.role === "assistant") {
    for (const entry of entries.slice(1)) {
      if (entry.role !== "toolResult" || typeof entry.tool !== "string" || !entry.tool.length)
        return "restored assistant group contains a fabricated or incomplete result";
    }
    return null;
  }
  if (entries.length !== 1) return "only an assistant tool-call group can contain result entries";
  if (owner.role !== "user" && owner.role !== "toolResult") return "restored group has an invalid owner role";
  return null;
}

// Preflight shared by every planner. Scope and previous-document checks run
// before any file or text is inspected, so every caller gets the same reasons.
export function transcriptPreflight(lastDoc: TranscriptDoc, scope: TranscriptScope): string | null {
  if (scope !== "safe" && scope !== "full") return "Transcript scope must be safe or full.";
  if (!lastDoc || lastDoc.version !== TRANSCRIPT_VERSION || !Array.isArray(lastDoc.entries))
    return "The previous transcript document is invalid.";
  if (lastDoc.scope !== scope)
    return `Transcript scope changed: previous document is ${String(lastDoc.scope)}, requested ${scope}. Rebuild the transcript.`;
  return null;
}

type PreviousDoc = {
  byId: Map<string, TranscriptEntry>;
  groups: Map<string, TranscriptEntry[]>;
  order: string[];
  notes: NoteAnchors;
};
// Validates the previous document once. Every planner (file, draft and range)
// judges the previous transcript by this single set of rules.
export function indexPreviousDoc(lastDoc: TranscriptDoc): PreviousDoc | string {
  const byId = new Map<string, TranscriptEntry>();
  const groups = new Map<string, TranscriptEntry[]>();
  const order: string[] = [];
  for (const entry of lastDoc.entries) {
    if (!entry || typeof entry !== "object" || !validId(entry.id))
      return "The previous transcript has an invalid entry id.";
    if (entry.role === "note") continue;
    if (entry.role !== "user" && entry.role !== "assistant" && entry.role !== "toolResult")
      return "The previous transcript has an invalid role.";
    if (byId.has(entry.id)) return `The previous transcript has a duplicate id: ${entry.id}.`;
    byId.set(entry.id, entry);
    order.push(entry.id);
    if (typeof entry.group !== "string" || !entry.group.length)
      return `The previous transcript entry ${entry.id} has no group.`;
    const group = groups.get(entry.group);
    if (group) group.push(entry);
    else groups.set(entry.group, [entry]);
  }
  return { byId, groups, order, notes: noteAnchors(lastDoc.entries) };
}

export function readTranscriptChanges(path: string, lastDoc: TranscriptDoc, scope: TranscriptScope): TranscriptChanges {
  const preflight = transcriptPreflight(lastDoc, scope);
  if (preflight) return rejected(preflight);
  let stat;
  try {
    stat = lstatSync(path);
  } catch (e: any) {
    return rejected(
      e?.code === "ENOENT"
        ? "The transcript file no longer exists."
        : `Cannot inspect the transcript file: ${String(e?.message ?? e)}`,
    );
  }
  if (!stat.isFile() || stat.isSymbolicLink())
    return rejected("Expected a regular transcript file, not a symlink or directory.");
  if (stat.size > MAX_TRANSCRIPT_FILE_BYTES) return rejected("Transcript exceeds the 32 MiB limit.");
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e: any) {
    return rejected(`Cannot read the transcript file: ${String(e?.message ?? e)}`);
  }
  return planTranscriptText(raw, lastDoc, scope);
}

// The one parser and validator for transcript JSON. The file path and the
// in-memory path both come through here, so their accept and reject rules match.
export function planTranscriptText(text: string, lastDoc: TranscriptDoc, scope: TranscriptScope): TranscriptChanges {
  const preflight = transcriptPreflight(lastDoc, scope);
  if (preflight) return rejected(preflight);
  if (typeof text !== "string") return rejected("Transcript text must be a string.");
  const raw = stripBom(text);
  if (byteSize(raw) > MAX_TRANSCRIPT_FILE_BYTES) return rejected("Transcript exceeds the 32 MiB limit.");
  let doc: any;
  try {
    doc = JSON.parse(raw);
  } catch (e: any) {
    return rejected(`Invalid transcript JSON: ${String(e?.message ?? e)}`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return rejected("Transcript must be a JSON object.");
  if (doc.version !== TRANSCRIPT_VERSION) return rejected(`Unsupported transcript version: ${String(doc.version)}.`);
  if ((doc.scope !== "safe" && doc.scope !== "full") || doc.scope !== scope)
    return rejected(`Transcript scope mismatch: expected ${scope}, found ${String(doc.scope)}.`);
  if (typeof doc.instructions !== "string" || !Array.isArray(doc.entries))
    return rejected("Transcript instructions or entries are missing.");
  if (doc.entries.length > MAX_ENTRIES) return rejected("Transcript contains too many entries.");

  // Compare the semantic content hash, never the stored hash alone: a user
  // editing this JSON by hand normally leaves the snapshot hash untouched.
  if (typeof lastDoc.hash === "string" && docHash(doc as TranscriptDoc) === lastDoc.hash) {
    return {
      status: "unchanged",
      toolEdits: [],
      omitGroups: [],
      restoreGroups: [],
      notes: noteAnchors(lastDoc.entries as any).notes,
      textEdits: [],
      assistantEdits: [],
      noteDrops: [],
      notesChanged: false,
    };
  }

  const indexed = indexPreviousDoc(lastDoc);
  if (typeof indexed === "string") return rejected(indexed);
  const { byId: lastById, groups: lastGroups, order: lastOrder, notes: lastNotes } = indexed;

  const incoming: TranscriptEntry[] = [];
  const incomingById = new Map<string, TranscriptEntry>();
  const incomingGroups = new Map<string, TranscriptEntry[]>();
  const usedNoteIds = new Set(lastNotes.ids);
  const seenIncomingNoteIds = new Set<string>();
  const noteOrder: { id: string; afterId: string | null; text: string }[] = [];
  let lastReal: string | null = null;
  for (let index = 0; index < doc.entries.length; index++) {
    const rawEntry = doc.entries[index];
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry))
      return rejected(`Entry ${index + 1} is not an object.`);
    const role = rawEntry.role;
    if (role !== "user" && role !== "assistant" && role !== "toolResult" && role !== "note")
      return rejected(`Entry ${index + 1} has an invalid role.`);
    if (role === "note") {
      if (typeof rawEntry.text !== "string" || !rawEntry.text.length)
        return rejected(`Note entry ${index + 1} requires non-empty text.`);
      if (rawEntry.id !== undefined && !validId(rawEntry.id))
        return rejected(`Note entry ${index + 1} has an invalid id.`);
      const id = rawEntry.id
        ? rawEntry.id
        : `note:${sha256Hex(`${lastReal ?? ""}\u0000${rawEntry.text}\u0000${index}`).slice(0, 16)}`;
      if (seenIncomingNoteIds.has(id) || (usedNoteIds.has(id) && !lastNotes.byId.has(id)))
        return rejected(`Note entry ${index + 1} reuses an id.`);
      seenIncomingNoteIds.add(id);
      usedNoteIds.add(id);
      noteOrder.push({ id, afterId: lastReal, text: rawEntry.text });
      continue;
    }
    if (!validId(rawEntry.id)) return rejected(`Entry ${index + 1} requires a stable id.`);
    if (rawEntry.text !== null && typeof rawEntry.text !== "string")
      return rejected(`Entry ${rawEntry.id} text must be a string or null.`);
    if (typeof rawEntry.group !== "string" || !rawEntry.group.length)
      return rejected(`Entry ${rawEntry.id} requires a group.`);
    if (rawEntry.role === "toolResult" && rawEntry.tool !== undefined && typeof rawEntry.tool !== "string")
      return rejected(`Tool result ${rawEntry.id} has an invalid tool name.`);
    if (incomingById.has(rawEntry.id)) return rejected(`Transcript has a duplicate id: ${rawEntry.id}.`);
    const previous = lastById.get(rawEntry.id);
    if (previous) {
      if (previous.role !== role)
        return rejected(`Entry ${rawEntry.id} changed role from ${previous.role} to ${role}.`);
      if (previous.group !== rawEntry.group) return rejected(`Entry ${rawEntry.id} changed group.`);
      if (previous.role === "toolResult" && previous.tool !== rawEntry.tool)
        return rejected(`Tool result ${rawEntry.id} changed its tool metadata.`);
    }
    const entry: TranscriptEntry = {
      id: rawEntry.id,
      role,
      group: rawEntry.group,
      editable: rawEntry.editable === true,
      text: rawEntry.text,
    };
    if (role === "toolResult") entry.tool = rawEntry.tool;
    if (typeof rawEntry.images === "number" && Number.isFinite(rawEntry.images) && rawEntry.images >= 0)
      entry.images = rawEntry.images;
    incoming.push(entry);
    incomingById.set(entry.id, entry);
    let group = incomingGroups.get(entry.group);
    if (!group) {
      group = [];
      incomingGroups.set(entry.group, group);
    }
    group.push(entry);
    lastReal = entry.id;
  }
  for (const note of noteOrder) {
    if (incomingById.has(note.id) || lastById.has(note.id))
      return rejected(`Note id ${note.id} collides with a real message id.`);
  }

  // Every real group must be either untouched, removed whole, or restored whole.
  const omitGroups: string[] = [];
  for (const [group, previousEntries] of lastGroups) {
    const present = incomingGroups.get(group) ?? [];
    if (present.length === 0) {
      if (isPositionalGroup(group))
        return rejected(
          `Group ${group} has no stable id (the host added it without a session entry), so it cannot be omitted; keep its entries.`,
        );
      omitGroups.push(group);
      continue;
    }
    const previousIds = previousEntries.map((e) => e.id);
    const presentIds = present.map((e) => e.id);
    if (
      presentIds.length !== previousIds.length ||
      presentIds.some((id) => !previousEntries.some((e) => e.id === id)) ||
      previousIds.some((id) => !presentIds.includes(id))
    ) {
      if (presentIds.some((id) => !previousEntries.some((e) => e.id === id)))
        return rejected(`Group ${group} gained fabricated or unknown entries; only a complete group can be restored.`);
      return rejected(`Group ${group} was partially deleted; delete every entry in the group to omit it.`);
    }
    if (presentIds.join("\u0000") !== previousIds.join("\u0000"))
      return rejected(`Real messages in group ${group} were reordered.`);
  }

  const manifest = groupManifest(lastDoc);
  const restoreGroups: string[] = [];
  for (const [group, entries] of incomingGroups) {
    if (lastGroups.has(group)) continue;
    const expected = manifest?.get(group);
    if (expected) {
      if (expected.length !== entries.length) return rejected(`Restored group ${group} is incomplete.`);
      for (let i = 0; i < entries.length; i++) {
        const want = expected[i]!,
          got = entries[i]!;
        if (
          want.id !== got.id ||
          want.role !== got.role ||
          want.group !== got.group ||
          want.tool !== got.tool ||
          want.text !== got.text ||
          (want.images ?? 0) !== (got.images ?? 0)
        ) {
          return rejected(`Restored group ${group} does not match the recorded group.`);
        }
      }
    } else {
      // A built document carries the complete branch manifest. Anything not in
      // it is a fabricated id/group, not a restoration.
      if (manifest) return rejected(`Unknown id or group ${group}; fabricated entries are not accepted.`);
      const reason = groupShapeRestorable(entries, group);
      if (reason) return rejected(`Cannot restore group ${group}: ${reason}.`);
    }
    restoreGroups.push(group);
  }

  // Existing real messages keep their relative order, even when unrelated
  // groups are omitted or restored.
  const common = incoming.filter((entry) => lastById.has(entry.id)).map((entry) => entry.id);
  const commonSet = new Set(common);
  const expectedOrder = lastOrder.filter((id) => commonSet.has(id));
  if (common.join("\u0000") !== expectedOrder.join("\u0000"))
    return rejected("Real messages were reordered; only notes may move.");

  const toolEdits: TranscriptToolEdit[] = [];
  const textEdits: TranscriptTextEdit[] = [];
  const assistantEdits: TranscriptTextEdit[] = [];
  const notesChanged = (() => {
    if (noteOrder.length !== lastNotes.notes.length) return true;
    for (let i = 0; i < noteOrder.length; i++) {
      const before = lastNotes.notes[i]!,
        after = noteOrder[i]!;
      if ((before.id ?? "") !== after.id || before.afterId !== after.afterId || before.text !== after.text) return true;
    }
    return false;
  })();
  const noteDrops = lastNotes.ids.filter((id) => !noteOrder.some((note) => note.id === id));
  // Safe scope permits adding, editing and deleting notes. Only moving an
  // existing note to another anchor needs full scope.
  // Reject note movement in safe scope, while allowing new notes anywhere.
  if (scope === "safe") {
    const previousOrder = lastNotes.notes
      .filter((note) => note.id)
      .map((note) => ({ id: note.id!, afterId: note.afterId }));
    const incomingExisting = noteOrder
      .filter((note) => lastNotes.byId.has(note.id))
      .map((note) => ({ id: note.id, afterId: note.afterId }));
    for (const note of incomingExisting) {
      const before = previousOrder.find((item) => item.id === note.id);
      if (before && before.afterId !== note.afterId) return rejected(`Moving note ${note.id} requires full scope.`);
    }
    const beforeAnchors = new Map<string, string[]>();
    for (const note of previousOrder) {
      const key = note.afterId ?? "";
      const list = beforeAnchors.get(key) ?? [];
      list.push(note.id);
      beforeAnchors.set(key, list);
    }
    for (const [anchor, ids] of beforeAnchors) {
      const present = incomingExisting.filter((note) => (note.afterId ?? "") === anchor).map((note) => note.id);
      const expected = ids.filter((id) => present.includes(id));
      if (present.join("\u0000") !== expected.join("\u0000"))
        return rejected("Moving note entries requires full scope.");
    }
  }

  const ignored: string[] = [];
  const seenToolEdits = new Set<string>();
  const seenTextEdits = new Set<string>();
  for (const entry of incoming) {
    const before = lastById.get(entry.id);
    if (!before) continue; // whole restored group entries are checked above
    if (entry.text === before.text) continue;
    if (before.role === "toolResult") {
      if (before.editable !== true) return rejected(`Tool result ${entry.id} is not editable.`);
      const replacement = toolReplacement(entry.id, entry.text, before.text ?? "");
      if (typeof replacement !== "string") {
        ignored.push(replacement.reason);
        continue;
      }
      if (replacement !== before.text && !seenToolEdits.has(entry.id)) {
        seenToolEdits.add(entry.id);
        toolEdits.push({ id: entry.id, replacement });
      }
      continue;
    }
    if (before.role === "note") continue;
    if (scope === "safe")
      return rejected(`${before.role === "user" ? "User messages" : "Assistant text"} are read-only in safe scope.`);
    if (entry.text === null) return rejected(`Entry ${entry.id} cannot be dropped with null text; use group omission.`);
    if (before.editable !== true)
      return rejected(
        `Entry ${entry.id} is not editable${before.role === "assistant" ? " (it carries thinking/signature data or lacks a stable id)" : ""}.`,
      );
    if (entry.text.length >= before.text!.length)
      return rejected(`Entry ${entry.id} must be shortened, not lengthened or kept at the same size.`);
    if (!seenTextEdits.has(entry.id)) {
      seenTextEdits.add(entry.id);
      const edit = { id: entry.id, replacement: entry.text };
      textEdits.push(edit);
      if (before.role === "assistant") assistantEdits.push(edit);
    }
  }

  const changed =
    toolEdits.length > 0 || omitGroups.length > 0 || restoreGroups.length > 0 || notesChanged || textEdits.length > 0;
  const skipped = ignored.length ? { ignored } : {};
  if (!changed)
    return {
      status: "unchanged",
      toolEdits: [],
      omitGroups: [],
      restoreGroups: [],
      notes: noteOrder,
      textEdits: [],
      assistantEdits: [],
      noteDrops: [],
      notesChanged: false,
      ...skipped,
    };
  return {
    status: "changed",
    toolEdits,
    omitGroups,
    restoreGroups,
    notes: noteOrder,
    textEdits,
    assistantEdits,
    noteDrops,
    notesChanged,
    ...skipped,
  };
}

function toolReplacement(id: string, next: string | null, previous: string): string | { reason: string } {
  const marker = markerFor(id);
  if (next === null) {
    if (marker.length >= previous.length)
      return { reason: `Dropping result ${id} would not shorten its visible text.` };
    return marker;
  }
  let summary = next;
  if (summary.startsWith(marker)) summary = summary.slice(marker.length).replace(/^\r?\n/, "");
  summary = summary.trim();
  const replacement = summary ? `${marker}\n${summary}` : marker;
  if (replacement.length >= previous.length)
    return { reason: `Result ${id} must be shortened, not lengthened or kept at the same size.` };
  return replacement;
}
