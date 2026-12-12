import { makeEntry, makeNoteEntry, normalizedNoteId, placeNotes } from "./entries.ts";
import { docParts, entrySerialization, hashEntries } from "./hashing.ts";
import { branchMessageList, isPositionalGroup, locateMessages } from "./locate.ts";
import { KNOWN_GROUPS } from "./model.ts";
import type {
  StructuralState,
  TranscriptBuildOptions,
  TranscriptDoc,
  TranscriptEntry,
  TranscriptScope,
} from "./model.ts";
import { normalizeStructural, textEditMap } from "./structural.ts";

export function buildTranscript(
  messages: any[],
  branch: readonly any[],
  edits: Map<string, string>,
  structural: StructuralState,
  scope: TranscriptScope,
  options: TranscriptBuildOptions = {},
): TranscriptDoc {
  if (scope !== "safe" && scope !== "full") throw new Error("Transcript scope must be safe or full");
  const cache = options.incremental === false ? undefined : options.cache;
  const state = normalizeStructural(structural);
  const textMap = textEditMap(state);
  const rows = locateMessages(messages, branch);
  const omitted = new Set(state.omitGroups.filter((group) => !isPositionalGroup(group)));
  const entries: TranscriptEntry[] = [];
  const usedNoteIds = new Set<string>();
  for (const row of rows) {
    if (omitted.has(row.group)) continue;
    const entry = makeEntry(row, scope, edits, textMap);
    if (entry) entries.push(entry);
  }
  for (const entry of entries) usedNoteIds.add(entry.id);
  const notes = state.notes.map((note, index) => ({
    ...note,
    id: normalizedNoteId(note, note.afterId, note.text, index, usedNoteIds),
  }));
  const withNotes = placeNotes(entries, notes, (entry) => entry.id, makeNoteEntry);
  const instructions =
    scope === "safe"
      ? "Edit text to shorten; set a toolResult text to null to drop it. Delete every entry in a group to omit that group. Add {role:'note', text:'...'} entries to insert notes. User and assistant text is read-only in safe scope. Never change ids, roles or real-message order; invalid edits are rejected whole. Edits that would not make a short result shorter are ignored. The hash field is informational; do not update it."
      : "Edit text to shorten; set a toolResult text to null to drop it. Delete every entry in a group to omit that group; add its complete entries to restore it. Add {role:'note', text:'...'} entries to insert notes; notes may be moved. User and assistant text may be shortened unless the assistant carries thinking/signature data. Never change ids, roles or real-message order; invalid edits are rejected whole. Edits that would not make a short result shorter are ignored. The hash field is informational; do not update it.";
  const compact = withNotes.map((entry) => entrySerialization(entry).compact);
  const pretty = withNotes.map((entry, index) =>
    cache?.entries?.[index] === entry && cache?.pretty?.[index]
      ? cache.pretty[index]
      : entrySerialization(entry).pretty,
  );
  const hashed = hashEntries(scope, instructions, withNotes, compact, cache);
  const base: TranscriptDoc = { version: 1, scope, instructions, entries: withNotes, hash: hashed.hash };
  docParts.set(base, { scope, instructions, entries: withNotes, compact, pretty, hash: hashed.hash });
  if (cache) {
    cache.scope = scope;
    cache.instructions = instructions;
    cache.entries = withNotes;
    cache.compact = compact;
    cache.pretty = pretty;
    cache.states = hashed.states;
    cache.hash = hashed.hash;
  }

  // Keep the complete branch group manifest (including groups omitted from the
  // visible document) available to the in-memory parent for safe restoration.
  const manifest = new Map<string, TranscriptEntry[]>();
  const branchMessages = branchMessageList(branch);
  for (const row of locateMessages(branchMessages, branch)) {
    const entry = makeEntry(row, scope, edits, textMap);
    if (!entry) continue;
    const list = manifest.get(entry.group);
    if (list) list.push(entry);
    else manifest.set(entry.group, [entry]);
  }
  Object.defineProperty(base, KNOWN_GROUPS, { value: manifest, enumerable: false, configurable: true });
  return base;
}
