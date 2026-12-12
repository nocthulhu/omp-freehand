import { isResult, textOf } from "../context.ts";
import { sha256Hex } from "../fs-utils.ts";
import { imageCount, messageParts, roleFor } from "./locate.ts";
import type { Located, StructuralNote, TranscriptEntry, TranscriptRole, TranscriptScope } from "./model.ts";

// Entry projections are keyed by the message object (history is append-only)
// plus every input that can change the visible entry: location, group,
// editability, scope and the active replacement string.
type Projection = {
  entryId: string;
  group: string;
  role: TranscriptRole;
  editable: boolean;
  scope: TranscriptScope;
  replacement: string | undefined;
  content: unknown;
  contentLength: number;
  tool: string | undefined;
  images: number | undefined;
  entry: TranscriptEntry;
};
const projections = new WeakMap<object, Projection>();
const noteEntries = new Map<string, TranscriptEntry>();

export function makeEntry(
  row: Located,
  scope: TranscriptScope,
  edits: Map<string, string>,
  structuralText: Map<string, string>,
): TranscriptEntry | null {
  const message = row.message;
  const role = roleFor(message);
  if (!role) return null;
  const replacement = isResult(message) ? edits.get(message.toolCallId) : structuralText.get(row.entryId);
  const editable = row.editable && (role === "toolResult" || scope === "full");
  const tool = role === "toolResult" && typeof message.toolName === "string" ? message.toolName : undefined;
  const images = imageCount(message) || undefined;
  const content = message?.content;
  const contentLength = Array.isArray(content) ? content.length : typeof content === "string" ? content.length : -1;
  const cached = message && typeof message === "object" ? projections.get(message) : undefined;
  if (
    cached &&
    cached.entryId === row.entryId &&
    cached.group === row.group &&
    cached.role === role &&
    cached.editable === editable &&
    cached.scope === scope &&
    cached.replacement === replacement &&
    cached.content === content &&
    cached.contentLength === contentLength &&
    cached.tool === tool &&
    cached.images === images
  )
    return cached.entry;
  const entry: TranscriptEntry = {
    id: row.entryId,
    role,
    group: row.group,
    editable,
    text: replacement ?? (isResult(message) ? textOf(message) : messageParts(message).text),
  };
  if (tool !== undefined) entry.tool = tool;
  if (images) entry.images = images;
  if (message && typeof message === "object") {
    projections.set(message, {
      entryId: row.entryId,
      group: row.group,
      role,
      editable,
      scope,
      replacement,
      content,
      contentLength,
      tool,
      images,
      entry,
    });
  }
  return entry;
}

export function makeNoteEntry(note: StructuralNote): TranscriptEntry {
  const key = `${note.id}\u0000${note.text}`;
  const cached = noteEntries.get(key);
  if (cached) return cached;
  const entry: TranscriptEntry = { id: note.id, role: "note", group: "note", editable: true, text: note.text };
  if (noteEntries.size >= 512) noteEntries.clear();
  noteEntries.set(key, entry);
  return entry;
}

export function normalizedNoteId(
  note: { id?: unknown },
  afterId: string | null,
  text: string,
  index: number,
  used: Set<string>,
): string {
  let id =
    typeof note.id === "string" && note.id.length
      ? note.id
      : `note:${sha256Hex(`${afterId ?? ""}\u0000${text}\u0000${index}`).slice(0, 16)}`;
  while (used.has(id)) id = `note:${sha256Hex(`${id}\u0000${index}\u0000${used.size}`).slice(0, 16)}`;
  used.add(id);
  return id;
}

// Insert note entries into an already visible entry list. Notes use the id of
// the preceding real entry as their anchor; notes at the start use null.
export function placeNotes<T>(
  base: T[],
  notes: StructuralNote[],
  idOf: (value: T) => string,
  make: (note: StructuralNote) => T,
): T[] {
  const valid = new Set(base.map(idOf));
  const groups = new Map<string, T[]>();
  for (const item of base) {
    const key = `g:${idOf(item)}`;
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }
  const start: T[] = [];
  const after = new Map<number, T[]>();
  const orphan: T[] = [];
  const ordered: StructuralNote[] = notes.map((note, index) => ({ ...note, id: note.id || `note:${index}` }));
  for (const note of ordered) {
    const item = make(note);
    if (note.afterId === null) {
      start.push(item);
      continue;
    }
    let index = base.findIndex((entry) => idOf(entry) === note.afterId);
    if (index < 0 && groups.has(note.afterId)) {
      const group = groups.get(note.afterId)!;
      index = group.length ? base.indexOf(group[group.length - 1]!) : -1;
    }
    if (index < 0 || !valid.has(idOf(base[index]!))) {
      orphan.push(item);
      continue;
    }
    const list = after.get(index);
    if (list) list.push(item);
    else after.set(index, [item]);
  }
  const out: T[] = [...start];
  base.forEach((item, index) => {
    out.push(item);
    for (const note of after.get(index) ?? []) out.push(note);
  });
  out.push(...orphan);
  return out;
}
