import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { BATCH_ENTRY } from "./common.ts";
import type { Edit } from "./common.ts";
import { digest, isResult, markerFor, textOf, textOnly } from "./context.ts";
// The live transcript holds the whole visible conversation, unlike the bounded
// 1 MiB export workspace, so long sessions need a larger ceiling.
const MAX_TRANSCRIPT_FILE_BYTES = 32 * 1024 * 1024;
// A separate, replayable structural journal. Tool-result text remains in the
// existing BATCH_ENTRY journal so every saved change stays independently
// reversible and compatible with V40 overlays.
export const TRANSCRIPT_ENTRY = "omp-freehand-transcript";
export const TRANSCRIPT_ENTRY_TYPE = TRANSCRIPT_ENTRY;
export const TRANSCRIPT_VERSION = 1;
export type TranscriptScope = "safe" | "full";
export type TranscriptRole = "user" | "assistant" | "toolResult" | "note";

export type TranscriptEntry = {
  id: string;
  role: TranscriptRole;
  group: string;
  tool?: string;
  editable: boolean;
  text: string | null;
  images?: number;
};

export type TranscriptDoc = {
  version: 1;
  scope: TranscriptScope;
  instructions: string;
  entries: TranscriptEntry[];
  hash: string;
};

export type StructuralNote = { id: string; afterId: string | null; text: string };
export type StructuralTextEdit = { id: string; replacement: string };
export type StructuralState = {
  omitGroups: string[];
  restoreGroups: string[];
  notes: StructuralNote[];
  textEdits: StructuralTextEdit[];
};

export type TranscriptToolEdit = { id: string; replacement: string | null };
export type TranscriptNoteChange = { id?: string; afterId: string | null; text: string };
export type TranscriptTextEdit = { id: string; replacement: string };
export type TranscriptChanges = {
  status: "unchanged" | "changed" | "rejected";
  reason?: string;
  toolEdits: TranscriptToolEdit[];
  omitGroups: string[];
  restoreGroups: string[];
  notes: TranscriptNoteChange[];
  assistantEdits?: TranscriptTextEdit[];
  // Additional, additive fields used by adoptTranscript. They do not change
  // the required result shape.
  textEdits?: TranscriptTextEdit[];
  noteDrops?: string[];
  notesChanged?: boolean;
  // Tool-result edits skipped because the reversible marker would not make them
  // shorter (tiny outputs). Reported, never fatal to the rest of the edit.
  ignored?: string[];
};

export type AdoptResult = {
  status: "unchanged" | "changed" | "rejected";
  reason?: string;
  ignored?: string[];
  journal: { entryType: string; payload: any }[];
};

type BranchEntry = { id: string; message: any; index: number; key: string | null };
type Located = {
  index: number;
  message: any;
  entry: BranchEntry | null;
  entryId: string;
  realId: string | null;
  toolCallId: string | null;
  group: string;
  editable: boolean;
};

const KNOWN_GROUPS = Symbol("omp-freehand.transcript.groups");
const MAX_ENTRIES = 10000;

export function emptyStructural(): StructuralState {
  return { omitGroups: [], restoreGroups: [], notes: [], textEdits: [] };
}

function normalizeStructural(value: any): StructuralState {
  const source = value && typeof value === "object" ? value : {};
  const strings = (v: any): string[] => Array.isArray(v) ? [...new Set(v.filter((x: any) => typeof x === "string" && x.length))] : [];
  const notes: StructuralNote[] = [];
  for (const raw of Array.isArray(source.notes) ? source.notes : []) {
    if (!raw || typeof raw.text !== "string" || !raw.text.length) continue;
    const afterId = raw.afterId === undefined ? null : raw.afterId;
    if (afterId !== null && (typeof afterId !== "string" || !afterId.length)) continue;
    const id = typeof raw.id === "string" && raw.id.length ? raw.id : `note:${digest(`${afterId ?? ""}\u0000${raw.text}\u0000${notes.length}`).slice(0, 16)}`;
    if (notes.some(n => n.id === id)) continue;
    notes.push({ id, afterId, text: raw.text });
  }
  const textEdits: StructuralTextEdit[] = [];
  for (const raw of Array.isArray(source.textEdits) ? source.textEdits : []) {
    if (!raw || typeof raw.id !== "string" || !raw.id.length || typeof raw.replacement !== "string") continue;
    const found = textEdits.find(e => e.id === raw.id);
    if (found) found.replacement = raw.replacement;
    else textEdits.push({ id: raw.id, replacement: raw.replacement });
  }
  const restores = strings(source.restoreGroups);
  const restored = new Set(restores);
  return { omitGroups: strings(source.omitGroups).filter(g => !restored.has(g)), restoreGroups: restores, notes, textEdits };
}

function byteSize(raw: string): number {
  return Buffer.byteLength(raw, "utf8");
}

function safeSessionLeaf(sessionId: string): string {
  const raw = String(sessionId);
  let safe = raw.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 96);
  if (!safe) safe = "session";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(safe)) safe = `_${safe}`;
  // A suffix keeps distinct session IDs distinct after lossy sanitization and
  // keeps the path stable for the same input.
  if (safe !== raw || raw.length > 96) safe = `${safe.slice(0, 80)}-${digest(raw).slice(0, 12)}`;
  return safe;
}

export function transcriptPathFor(sessionId: string, baseDir?: string): string {
  if (typeof sessionId !== "string" || !sessionId.length) throw new Error("A session ID is required for a transcript path");
  const root = baseDir ? resolve(baseDir) : join(tmpdir(), "omp-freehand");
  const dir = join(root, safeSessionLeaf(sessionId));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* POSIX mode is best-effort on non-POSIX filesystems. */ }
  return join(dir, "transcript.json");
}

function messageParts(message: any): { text: string; images: number } {
  const content = message?.content;
  if (typeof content === "string") return { text: content, images: 0 };
  if (!Array.isArray(content)) return { text: "", images: 0 };
  const text: string[] = [];
  let images = 0;
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") text.push(block.text);
    else if (block?.type === "image") images++;
  }
  return { text: text.join("\n"), images };
}

function imageCount(message: any): number {
  const content = message?.content;
  return Array.isArray(content) ? content.filter((b: any) => b?.type === "image").length : 0;
}

function hasSignature(value: any, depth = 0): boolean {
  if (!value || typeof value !== "object" || depth > 3) return false;
  for (const key of Object.keys(value)) {
    if (/signature/i.test(key) && value[key] != null) return true;
  }
  return false;
}

function protectedAssistant(message: any): boolean {
  if (!message || message.role !== "assistant") return false;
  if (message.providerPayload != null) return true;
  for (const key of Object.keys(message)) {
    if (/signature|thinking/i.test(key) && message[key] != null && key !== "content") return true;
  }
  if (!Array.isArray(message.content)) return false;
  for (const block of message.content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "thinking" || block.type === "redactedThinking") return true;
    if (hasSignature(block)) return true;
  }
  return false;
}

function entryKey(message: any): string | null {
  try { return JSON.stringify(message); } catch { return null; }
}

function branchEntries(branch: readonly any[]): { entries: BranchEntry[]; counts: Map<string, number> } {
  const entries: BranchEntry[] = [];
  const counts = new Map<string, number>();
  branch.forEach((entry, index) => {
    if (entry?.type !== "message" || !entry.message || typeof entry.message !== "object") return;
    if (typeof entry.id !== "string" || !entry.id.length) return;
    counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
    entries.push({ id: entry.id, message: entry.message, index, key: entryKey(entry.message) });
  });
  return { entries, counts };
}

function branchMessageList(branch: readonly any[]): any[] {
  return branch.filter(e => e?.type === "message" && e.message && typeof e.message === "object").map(e => e.message);
}

function locateMessages(messages: readonly any[], branch: readonly any[]): Located[] {
  const { entries, counts } = branchEntries(branch);
  const byObject = new Map<any, BranchEntry[]>();
  const byKey = new Map<string, BranchEntry[]>();
  for (const entry of entries) {
    const list = byObject.get(entry.message);
    if (list) list.push(entry); else byObject.set(entry.message, [entry]);
    if (entry.key) {
      const keyed = byKey.get(entry.key);
      if (keyed) keyed.push(entry); else byKey.set(entry.key, [entry]);
    }
  }
  const used = new Set<BranchEntry>();
  const rows: Located[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    let chosen: BranchEntry | null = null;
    const candidates: BranchEntry[] = [];
    if (message && typeof message === "object") {
      for (const entry of byObject.get(message) ?? []) candidates.push(entry);
      if (!candidates.length) {
        const key = entryKey(message);
        if (key) for (const entry of byKey.get(key) ?? []) candidates.push(entry);
      }
    }
    const unused = candidates.filter(entry => !used.has(entry) && counts.get(entry.id) === 1);
    if (unused.length === 1) { chosen = unused[0]!; used.add(chosen); }
    const realId = chosen?.id ?? null;
    const entryId = isResult(message) && typeof message.toolCallId === "string" && message.toolCallId.length
      ? message.toolCallId
      : realId ?? `pos:${index}`;
    rows.push({
      index,
      message,
      entry: chosen,
      entryId,
      realId,
      toolCallId: isResult(message) ? message.toolCallId : null,
      group: "",
      editable: false,
    });
  }

  const owners = new Map<string, Located | null>();
  for (const row of rows) {
    if (row.message?.role !== "assistant" || !Array.isArray(row.message.content)) continue;
    for (const block of row.message.content) {
      if (block?.type !== "toolCall" || typeof block.id !== "string" || !block.id.length) continue;
      if (owners.has(block.id)) owners.set(block.id, null);
      else owners.set(block.id, row);
    }
  }
  for (const row of rows) if (!isResult(row.message)) row.group = `g:${row.entryId}`;
  for (const row of rows) {
    if (!isResult(row.message)) continue;
    const owner = owners.get(row.message.toolCallId);
    row.group = owner ? owner.group || `g:${owner.entryId}` : `g:${row.entryId}`;
  }

  const activeToolCounts = new Map<string, number>();
  const branchToolCounts = new Map<string, number>();
  for (const message of messages) if (isResult(message)) activeToolCounts.set(message.toolCallId, (activeToolCounts.get(message.toolCallId) ?? 0) + 1);
  for (const message of branchMessageList(branch)) if (isResult(message)) branchToolCounts.set(message.toolCallId, (branchToolCounts.get(message.toolCallId) ?? 0) + 1);
  for (const row of rows) {
    const message = row.message;
    const stable = row.entryId !== `pos:${row.index}`;
    if (message?.role === "toolResult" && isResult(message)) {
      row.editable = stable && textOnly(message) && (activeToolCounts.get(message.toolCallId) ?? 0) === 1 && (branchToolCounts.get(message.toolCallId) ?? 0) === 1;
    } else if (message?.role === "user") {
      row.editable = stable;
    } else if (message?.role === "assistant") {
      row.editable = stable && !protectedAssistant(message);
    } else {
      row.editable = false;
    }
  }
  return rows;
}

function roleFor(message: any): TranscriptRole | null {
  if (isResult(message)) return "toolResult";
  if (message?.role === "user" || message?.role === "assistant") return message.role;
  return null;
}

function textEditMap(structural: StructuralState): Map<string, string> {
  const map = new Map<string, string>();
  for (const edit of structural.textEdits) map.set(edit.id, edit.replacement);
  return map;
}

function currentText(row: Located, edits: Map<string, string>, structuralText: Map<string, string>): string {
  if (isResult(row.message)) return edits.get(row.message.toolCallId) ?? textOf(row.message);
  return structuralText.get(row.entryId) ?? messageParts(row.message).text;
}

function makeEntry(row: Located, scope: TranscriptScope, edits: Map<string, string>, structuralText: Map<string, string>): TranscriptEntry | null {
  const role = roleFor(row.message);
  if (!role) return null;
  const entry: TranscriptEntry = {
    id: row.entryId,
    role,
    group: row.group,
    editable: row.editable && (role === "toolResult" || scope === "full"),
    text: currentText(row, edits, structuralText),
  };
  if (role === "toolResult" && typeof row.message.toolName === "string") entry.tool = row.message.toolName;
  const images = imageCount(row.message);
  if (images) entry.images = images;
  return entry;
}

function normalizedNoteId(note: { id?: unknown }, afterId: string | null, text: string, index: number, used: Set<string>): string {
  let id = typeof note.id === "string" && note.id.length ? note.id : `note:${digest(`${afterId ?? ""}\u0000${text}\u0000${index}`).slice(0, 16)}`;
  while (used.has(id)) id = `note:${digest(`${id}\u0000${index}\u0000${used.size}`).slice(0, 16)}`;
  used.add(id);
  return id;
}

// Insert note entries into an already visible entry list. Notes use the id of
// the preceding real entry as their anchor; notes at the start use null.
function placeNotes<T>(base: T[], notes: StructuralNote[], idOf: (value: T) => string, make: (note: StructuralNote) => T): T[] {
  const valid = new Set(base.map(idOf));
  const groups = new Map<string, T[]>();
  for (const item of base) {
    const key = `g:${idOf(item)}`;
    const list = groups.get(key);
    if (list) list.push(item); else groups.set(key, [item]);
  }
  const start: T[] = [];
  const after = new Map<number, T[]>();
  const orphan: T[] = [];
  const ordered: StructuralNote[] = notes.map((note, index) => ({ ...note, id: note.id || `note:${index}` }));
  for (const note of ordered) {
    const item = make(note);
    if (note.afterId === null) { start.push(item); continue; }
    let index = base.findIndex(entry => idOf(entry) === note.afterId);
    if (index < 0 && groups.has(note.afterId)) {
      const group = groups.get(note.afterId)!;
      index = group.length ? base.indexOf(group[group.length - 1]!) : -1;
    }
    if (index < 0 || !valid.has(idOf(base[index]!))) { orphan.push(item); continue; }
    const list = after.get(index);
    if (list) list.push(item); else after.set(index, [item]);
  }
  const out: T[] = [...start];
  base.forEach((item, index) => {
    out.push(item);
    for (const note of after.get(index) ?? []) out.push(note);
  });
  out.push(...orphan);
  return out;
}

function docHash(doc: Pick<TranscriptDoc, "version" | "scope" | "instructions" | "entries">): string {
  return digest(JSON.stringify({ version: doc.version, scope: doc.scope, instructions: doc.instructions, entries: doc.entries }));
}

export function transcriptHash(doc: Pick<TranscriptDoc, "version" | "scope" | "instructions" | "entries">): string {
  return docHash(doc);
}

export function buildTranscript(messages: any[], branch: readonly any[], edits: Map<string, string>, structural: StructuralState, scope: TranscriptScope): TranscriptDoc {
  if (scope !== "safe" && scope !== "full") throw new Error("Transcript scope must be safe or full");
  const state = normalizeStructural(structural);
  const textMap = textEditMap(state);
  const rows = locateMessages(messages, branch);
  const omitted = new Set(state.omitGroups);
  const entries: TranscriptEntry[] = [];
  const usedNoteIds = new Set<string>();
  for (const row of rows) {
    if (omitted.has(row.group)) continue;
    const entry = makeEntry(row, scope, edits, textMap);
    if (entry) entries.push(entry);
  }
  for (const entry of entries) usedNoteIds.add(entry.id);
  const notes = state.notes.map((note, index) => ({ ...note, id: normalizedNoteId(note, note.afterId, note.text, index, usedNoteIds) }));
  const withNotes = placeNotes(
    entries,
    notes,
    entry => entry.id,
    note => ({ id: note.id, role: "note" as const, group: "note", editable: true, text: note.text }),
  );
  const base: TranscriptDoc = {
    version: 1,
    scope,
    instructions: scope === "safe"
      ? "Edit text to shorten; set a toolResult text to null to drop it. Delete every entry in a group to omit that group. Add {role:'note', text:'...'} entries to insert notes. User and assistant text is read-only in safe scope. Never change ids, roles or real-message order; invalid edits are rejected whole. Edits that would not make a short result shorter are ignored. The hash field is informational; do not update it."
      : "Edit text to shorten; set a toolResult text to null to drop it. Delete every entry in a group to omit that group; add its complete entries to restore it. Add {role:'note', text:'...'} entries to insert notes; notes may be moved. User and assistant text may be shortened unless the assistant carries thinking/signature data. Never change ids, roles or real-message order; invalid edits are rejected whole. Edits that would not make a short result shorter are ignored. The hash field is informational; do not update it.",
    entries: withNotes,
    hash: "",
  };
  base.hash = docHash(base);

  // Keep the complete branch group manifest (including groups omitted from the
  // visible document) available to the in-memory parent for safe restoration.
  const manifest = new Map<string, TranscriptEntry[]>();
  const branchMessages = branchMessageList(branch);
  for (const row of locateMessages(branchMessages, branch)) {
    const entry = makeEntry(row, scope, edits, textMap);
    if (!entry) continue;
    const list = manifest.get(entry.group);
    if (list) list.push(entry); else manifest.set(entry.group, [entry]);
  }
  Object.defineProperty(base, KNOWN_GROUPS, { value: manifest, enumerable: false, configurable: true });
  return base;
}

export function writeTranscriptFile(path: string, doc: TranscriptDoc, opts?: { previousHash?: string }): string {
  if (typeof path !== "string" || !path.length) throw new Error("A transcript path is required");
  if (!doc || doc.version !== TRANSCRIPT_VERSION || (doc.scope !== "safe" && doc.scope !== "full") || !Array.isArray(doc.entries)) throw new Error("Invalid transcript document");
  const hash = docHash(doc);
  const output = JSON.stringify({ version: TRANSCRIPT_VERSION, scope: doc.scope, instructions: doc.instructions, entries: doc.entries, hash }, null, 2) + "\n";
  if (byteSize(output) > MAX_TRANSCRIPT_FILE_BYTES) throw new Error("Transcript exceeds the 32 MiB limit");
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* best effort */ }
  let exists = false;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Refusing to write a transcript through a non-regular path");
    exists = true;
  } catch (e: unknown) {
    // Node fs errors carry a string `code`; anything else is a real failure.
    if ((e as { code?: string } | null)?.code !== "ENOENT") throw e;
  }
  // Skip an unchanged rewrite from the caller's in-memory hash; never re-read
  // and hash the previous file. The lstat check above still refuses symlinks.
  if (exists && opts?.previousHash !== undefined && opts.previousHash === hash) return hash;
  const temp = join(dir, `.transcript-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, output, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    try { unlinkSync(temp); } catch (e: any) { if (e?.code !== "ENOENT") throw e; }
  }
  return hash;
}

function rejected(reason: string): TranscriptChanges {
  return { status: "rejected", reason, toolEdits: [], omitGroups: [], restoreGroups: [], notes: [], textEdits: [], assistantEdits: [], noteDrops: [], notesChanged: false };
}

function validId(value: any): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\u0000\r\n]/.test(value);
}

function noteAnchors(entries: readonly any[]): { notes: TranscriptNoteChange[]; ids: string[]; byId: Map<string, TranscriptNoteChange & { id: string }> } {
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
      if (id) { ids.push(id); byId.set(id, note as TranscriptNoteChange & { id: string }); }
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
  const ownerIndex = entries.findIndex(entry => entry.id === ownerId);
  if (ownerIndex < 0) return "restored group is missing its owner entry";
  const owner = entries[ownerIndex]!;
  if (ownerIndex !== 0) return "restored group owner must precede its results";
  if (owner.role === "assistant") {
    for (const entry of entries.slice(1)) {
      if (entry.role !== "toolResult" || typeof entry.tool !== "string" || !entry.tool.length) return "restored assistant group contains a fabricated or incomplete result";
    }
    return null;
  }
  if (entries.length !== 1) return "only an assistant tool-call group can contain result entries";
  if (owner.role !== "user" && owner.role !== "toolResult") return "restored group has an invalid owner role";
  return null;
}

export function readTranscriptChanges(path: string, lastDoc: TranscriptDoc, scope: TranscriptScope): TranscriptChanges {
  if (scope !== "safe" && scope !== "full") return rejected("Transcript scope must be safe or full.");
  if (!lastDoc || lastDoc.version !== TRANSCRIPT_VERSION || !Array.isArray(lastDoc.entries)) return rejected("The previous transcript document is invalid.");
  if (lastDoc.scope !== scope) return rejected(`Transcript scope changed: previous document is ${String(lastDoc.scope)}, requested ${scope}. Rebuild the transcript.`);
  let stat;
  try { stat = lstatSync(path); } catch (e: any) {
    return rejected(e?.code === "ENOENT" ? "The transcript file no longer exists." : `Cannot inspect the transcript file: ${String(e?.message ?? e)}`);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return rejected("Expected a regular transcript file, not a symlink or directory.");
  if (stat.size > MAX_TRANSCRIPT_FILE_BYTES) return rejected("Transcript exceeds the 32 MiB limit.");
  let raw: string;
  try { raw = readFileSync(path, "utf8").replace(/^\uFEFF/, ""); } catch (e: any) { return rejected(`Cannot read the transcript file: ${String(e?.message ?? e)}`); }
  if (byteSize(raw) > MAX_TRANSCRIPT_FILE_BYTES) return rejected("Transcript exceeds the 32 MiB limit.");
  let doc: any;
  try { doc = JSON.parse(raw); } catch (e: any) { return rejected(`Invalid transcript JSON: ${String(e?.message ?? e)}`); }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return rejected("Transcript must be a JSON object.");
  if (doc.version !== TRANSCRIPT_VERSION) return rejected(`Unsupported transcript version: ${String(doc.version)}.`);
  if ((doc.scope !== "safe" && doc.scope !== "full") || doc.scope !== scope) return rejected(`Transcript scope mismatch: expected ${scope}, found ${String(doc.scope)}.`);
  if (typeof doc.instructions !== "string" || !Array.isArray(doc.entries)) return rejected("Transcript instructions or entries are missing.");
  if (doc.entries.length > MAX_ENTRIES) return rejected("Transcript contains too many entries.");

  // Compare the semantic content hash, never the stored hash alone: a user
  // editing this JSON by hand normally leaves the snapshot hash untouched.
  if (typeof lastDoc.hash === "string" && docHash(doc as TranscriptDoc) === lastDoc.hash) {
    return { status: "unchanged", toolEdits: [], omitGroups: [], restoreGroups: [], notes: noteAnchors(lastDoc.entries as any).notes, textEdits: [], assistantEdits: [], noteDrops: [], notesChanged: false };
  }

  const lastById = new Map<string, TranscriptEntry>();
  const lastGroups = new Map<string, TranscriptEntry[]>();
  const lastOrder: string[] = [];
  const lastNotes = noteAnchors(lastDoc.entries as any);
  for (const entry of lastDoc.entries) {
    if (!entry || typeof entry !== "object" || !validId(entry.id)) return rejected("The previous transcript has an invalid entry id.");
    if (entry.role === "note") continue;
    if (entry.role !== "user" && entry.role !== "assistant" && entry.role !== "toolResult") return rejected("The previous transcript has an invalid role.");
    if (lastById.has(entry.id)) return rejected(`The previous transcript has a duplicate id: ${entry.id}.`);
    lastById.set(entry.id, entry);
    lastOrder.push(entry.id);
    if (typeof entry.group !== "string" || !entry.group.length) return rejected(`The previous transcript entry ${entry.id} has no group.`);
    const group = lastGroups.get(entry.group);
    if (group) group.push(entry); else lastGroups.set(entry.group, [entry]);
  }

  const incoming: TranscriptEntry[] = [];
  const incomingById = new Map<string, TranscriptEntry>();
  const incomingGroups = new Map<string, TranscriptEntry[]>();
  const usedNoteIds = new Set(lastNotes.ids);
  const noteOrder: { id: string; afterId: string | null; text: string }[] = [];
  let lastReal: string | null = null;
  for (let index = 0; index < doc.entries.length; index++) {
    const rawEntry = doc.entries[index];
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return rejected(`Entry ${index + 1} is not an object.`);
    const role = rawEntry.role;
    if (role !== "user" && role !== "assistant" && role !== "toolResult" && role !== "note") return rejected(`Entry ${index + 1} has an invalid role.`);
    if (role === "note") {
      if (typeof rawEntry.text !== "string" || !rawEntry.text.length) return rejected(`Note entry ${index + 1} requires non-empty text.`);
      if (rawEntry.id !== undefined && !validId(rawEntry.id)) return rejected(`Note entry ${index + 1} has an invalid id.`);
      const id = rawEntry.id ? rawEntry.id : `note:${digest(`${lastReal ?? ""}\u0000${rawEntry.text}\u0000${index}`).slice(0, 16)}`;
      if (usedNoteIds.has(id) && !lastNotes.byId.has(id)) return rejected(`Note entry ${index + 1} reuses an id.`);
      usedNoteIds.add(id);
      noteOrder.push({ id, afterId: lastReal, text: rawEntry.text });
      continue;
    }
    if (!validId(rawEntry.id)) return rejected(`Entry ${index + 1} requires a stable id.`);
    if (rawEntry.text !== null && typeof rawEntry.text !== "string") return rejected(`Entry ${rawEntry.id} text must be a string or null.`);
    if (typeof rawEntry.group !== "string" || !rawEntry.group.length) return rejected(`Entry ${rawEntry.id} requires a group.`);
    if (rawEntry.role === "toolResult" && rawEntry.tool !== undefined && typeof rawEntry.tool !== "string") return rejected(`Tool result ${rawEntry.id} has an invalid tool name.`);
    if (incomingById.has(rawEntry.id)) return rejected(`Transcript has a duplicate id: ${rawEntry.id}.`);
    const previous = lastById.get(rawEntry.id);
    if (previous) {
      if (previous.role !== role) return rejected(`Entry ${rawEntry.id} changed role from ${previous.role} to ${role}.`);
      if (previous.group !== rawEntry.group) return rejected(`Entry ${rawEntry.id} changed group.`);
      if (previous.role === "toolResult" && previous.tool !== rawEntry.tool) return rejected(`Tool result ${rawEntry.id} changed its tool metadata.`);
    }
    const entry: TranscriptEntry = {
      id: rawEntry.id,
      role,
      group: rawEntry.group,
      editable: rawEntry.editable === true,
      text: rawEntry.text,
    };
    if (role === "toolResult") entry.tool = rawEntry.tool;
    if (typeof rawEntry.images === "number" && Number.isFinite(rawEntry.images) && rawEntry.images >= 0) entry.images = rawEntry.images;
    incoming.push(entry);
    incomingById.set(entry.id, entry);
    let group = incomingGroups.get(entry.group);
    if (!group) { group = []; incomingGroups.set(entry.group, group); }
    group.push(entry);
    lastReal = entry.id;
  }
  for (const note of noteOrder) {
    if (incomingById.has(note.id) || lastById.has(note.id)) return rejected(`Note id ${note.id} collides with a real message id.`);
  }


  // Every real group must be either untouched, removed whole, or restored whole.
  const omitGroups: string[] = [];
  for (const [group, previousEntries] of lastGroups) {
    const present = incomingGroups.get(group) ?? [];
    if (present.length === 0) { omitGroups.push(group); continue; }
    const previousIds = previousEntries.map(e => e.id);
    const presentIds = present.map(e => e.id);
    if (presentIds.length !== previousIds.length || presentIds.some(id => !previousEntries.some(e => e.id === id)) ||
      previousIds.some(id => !presentIds.includes(id))) {
      if (presentIds.some(id => !previousEntries.some(e => e.id === id))) return rejected(`Group ${group} gained fabricated or unknown entries; only a complete group can be restored.`);
      return rejected(`Group ${group} was partially deleted; delete every entry in the group to omit it.`);
    }
    if (presentIds.join("\u0000") !== previousIds.join("\u0000")) return rejected(`Real messages in group ${group} were reordered.`);
  }

  const manifest = groupManifest(lastDoc);
  const restoreGroups: string[] = [];
  for (const [group, entries] of incomingGroups) {
    if (lastGroups.has(group)) continue;
    const expected = manifest?.get(group);
    if (expected) {
      if (expected.length !== entries.length) return rejected(`Restored group ${group} is incomplete.`);
      for (let i = 0; i < entries.length; i++) {
        const want = expected[i]!, got = entries[i]!;
        if (want.id !== got.id || want.role !== got.role || want.group !== got.group || want.tool !== got.tool || want.text !== got.text || (want.images ?? 0) !== (got.images ?? 0)) {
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
  const common = incoming.filter(entry => lastById.has(entry.id)).map(entry => entry.id);
  const commonSet = new Set(common);
  const expectedOrder = lastOrder.filter(id => commonSet.has(id));
  if (common.join("\u0000") !== expectedOrder.join("\u0000")) return rejected("Real messages were reordered; only notes may move.");

  const toolEdits: TranscriptToolEdit[] = [];
  const textEdits: TranscriptTextEdit[] = [];
  const assistantEdits: TranscriptTextEdit[] = [];
  const notesChanged = (() => {
    if (noteOrder.length !== lastNotes.notes.length) return true;
    for (let i = 0; i < noteOrder.length; i++) {
      const before = lastNotes.notes[i]!, after = noteOrder[i]!;
      if ((before.id ?? "") !== after.id || before.afterId !== after.afterId || before.text !== after.text) return true;
    }
    return false;
  })();
  const noteDrops = lastNotes.ids.filter(id => !noteOrder.some(note => note.id === id));
  // Safe scope permits adding, editing and deleting notes. Only moving an
  // existing note to another anchor needs full scope.
  // Reject note movement in safe scope, while allowing new notes anywhere.
  if (scope === "safe") {
    const previousOrder = lastNotes.notes.filter(note => note.id).map(note => ({ id: note.id!, afterId: note.afterId }));
    const incomingExisting = noteOrder.filter(note => lastNotes.byId.has(note.id)).map(note => ({ id: note.id, afterId: note.afterId }));
    for (const note of incomingExisting) {
      const before = previousOrder.find(item => item.id === note.id);
      if (before && before.afterId !== note.afterId) return rejected(`Moving note ${note.id} requires full scope.`);
    }
    const beforeAnchors = new Map<string, string[]>();
    for (const note of previousOrder) {
      const key = note.afterId ?? "";
      const list = beforeAnchors.get(key) ?? [];
      list.push(note.id); beforeAnchors.set(key, list);
    }
    for (const [anchor, ids] of beforeAnchors) {
      const present = incomingExisting.filter(note => (note.afterId ?? "") === anchor).map(note => note.id);
      const expected = ids.filter(id => present.includes(id));
      if (present.join("\u0000") !== expected.join("\u0000")) return rejected("Moving note entries requires full scope.");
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
      const replacement = toolReplacement(entry.id, entry.text, before.text);
      if (typeof replacement !== "string") { ignored.push(replacement.reason); continue; }
      if (replacement !== before.text && !seenToolEdits.has(entry.id)) { seenToolEdits.add(entry.id); toolEdits.push({ id: entry.id, replacement }); }
      continue;
    }
    if (before.role === "note") continue;
    if (scope === "safe") return rejected(`${before.role === "user" ? "User messages" : "Assistant text"} are read-only in safe scope.`);
    if (entry.text === null) return rejected(`Entry ${entry.id} cannot be dropped with null text; use group omission.`);
    if (before.editable !== true) return rejected(`Entry ${entry.id} is not editable${before.role === "assistant" ? " (it carries thinking/signature data or lacks a stable id)" : ""}.`);
    if (entry.text.length >= before.text!.length) return rejected(`Entry ${entry.id} must be shortened, not lengthened or kept at the same size.`);
    if (!seenTextEdits.has(entry.id)) {
      seenTextEdits.add(entry.id);
      const edit = { id: entry.id, replacement: entry.text };
      textEdits.push(edit);
      if (before.role === "assistant") assistantEdits.push(edit);
    }
  }

  const changed = toolEdits.length > 0 || omitGroups.length > 0 || restoreGroups.length > 0 || notesChanged || textEdits.length > 0;
  const skipped = ignored.length ? { ignored } : {};
  if (!changed) return { status: "unchanged", toolEdits: [], omitGroups: [], restoreGroups: [], notes: noteOrder, textEdits: [], assistantEdits: [], noteDrops: [], notesChanged: false, ...skipped };
  return { status: "changed", toolEdits, omitGroups, restoreGroups, notes: noteOrder, textEdits, assistantEdits, noteDrops, notesChanged, ...skipped };
}

function toolReplacement(id: string, next: string | null, previous: string): string | { reason: string } {
  const marker = markerFor(id);
  if (next === null) {
    if (marker.length >= previous.length) return { reason: `Dropping result ${id} would not shorten its visible text.` };
    return marker;
  }
  let summary = next;
  if (summary.startsWith(marker)) summary = summary.slice(marker.length).replace(/^\r?\n/, "");
  summary = summary.trim();
  const replacement = summary ? `${marker}\n${summary}` : marker;
  if (replacement.length >= previous.length) return { reason: `Result ${id} must be shortened, not lengthened or kept at the same size.` };
  return replacement;
}

function cloneMessage(message: any, content: any): any {
  const descriptors = Object.getOwnPropertyDescriptors(message);
  descriptors.content = { ...descriptors.content, value: content };
  return Object.create(Object.getPrototypeOf(message), descriptors);
}

function replaceMessageText(message: any, text: string): any {
  if (typeof message.content === "string") return cloneMessage(message, text);
  if (!Array.isArray(message.content)) return cloneMessage(message, [{ type: "text", text }]);
  let placed = false;
  const content: any[] = [];
  for (const block of message.content) {
    if (block?.type === "text") {
      if (!placed) { content.push({ ...block, text }); placed = true; }
    } else content.push(block);
  }
  if (!placed) content.unshift({ type: "text", text });
  return cloneMessage(message, content);
}

export function readStructural(branch: readonly any[]): StructuralState {
  const omitted = new Set<string>();
  const restored = new Set<string>();
  const notes: StructuralNote[] = [];
  const textEdits = new Map<string, string>();
  const usedNoteIds = new Set<string>();
  let noteCounter = 0;
  for (const entry of branch) {
    if (entry?.type !== "custom" || entry.customType !== TRANSCRIPT_ENTRY || !entry.data || typeof entry.data !== "object") continue;
    const data = entry.data as any;
    if (Array.isArray(data.omitGroups)) for (const group of data.omitGroups) if (typeof group === "string" && group.length) omitted.add(group);
    if (Array.isArray(data.restoreGroups)) for (const group of data.restoreGroups) if (typeof group === "string" && group.length) { omitted.delete(group); restored.add(group); }
    if (Array.isArray(data.notes)) {
      for (const raw of data.notes) {
        if (!raw || typeof raw !== "object") continue;
        const text = raw.text;
        let id = typeof raw.id === "string" && raw.id.length ? raw.id : "";
        if (text === null) {
          if (id) {
            const index = notes.findIndex(note => note.id === id);
            if (index >= 0) notes.splice(index, 1);
            usedNoteIds.delete(id);
          }
          continue;
        }
        if (typeof text !== "string" || !text.length) continue;
        const afterId = raw.afterId === undefined ? null : raw.afterId;
        if (afterId !== null && (typeof afterId !== "string" || !afterId.length)) continue;
        if (!id) {
          do { id = `note:${digest(`${afterId ?? ""}\u0000${text}\u0000${noteCounter++}`).slice(0, 16)}`; } while (usedNoteIds.has(id));
        }
        const note = { id, afterId: afterId as string | null, text };
        const index = notes.findIndex(existing => existing.id === id);
        if (index >= 0) notes[index] = note; else notes.push(note);
        usedNoteIds.add(id);
      }
    }
    if (Array.isArray(data.textEdits)) {
      for (const raw of data.textEdits) {
        if (!raw || typeof raw.id !== "string" || !raw.id.length) continue;
        if (raw.replacement === null) textEdits.delete(raw.id);
        else if (typeof raw.replacement === "string") textEdits.set(raw.id, raw.replacement);
      }
    }
  }
  return {
    omitGroups: [...omitted],
    restoreGroups: [...restored],
    notes,
    textEdits: [...textEdits].map(([id, replacement]) => ({ id, replacement })),
  };
}

export function applyStructural(messages: any[], branch: readonly any[], structural: StructuralState): any[] {
  const state = normalizeStructural(structural);
  const restored = new Set(state.restoreGroups);
  const omitted = new Set(state.omitGroups.filter(group => !restored.has(group)));
  const textMap = textEditMap(state);
  const rows = locateMessages(messages, branch);
  const kept = rows.filter(row => !omitted.has(row.group));

  let changed = kept.length !== rows.length;
  const output: { row: Located; message: any }[] = [];
  for (const row of kept) {
    let message = row.message;
    const replacement = textMap.get(row.entryId);
    if (replacement !== undefined && (message?.role === "user" || message?.role === "assistant") && replacement !== currentText(row, new Map(), new Map())) {
      if (message.role !== "assistant" || !protectedAssistant(message)) {
        message = replaceMessageText(message, replacement);
        changed = true;
      }
    }
    output.push({ row, message });
  }

  const ids = new Set<string>();
  for (const item of output) ids.add(item.row.entryId);
  const start: StructuralNote[] = [];
  const after = new Map<number, StructuralNote[]>();
  const orphan: StructuralNote[] = [];
  let lastIndex = new Map<string, number>();
  output.forEach((item, index) => lastIndex.set(item.row.entryId, index));
  for (const note of state.notes) {
    if (note.afterId === null) { start.push(note); continue; }
    let index = lastIndex.get(note.afterId);
    if (index === undefined) {
      const grouped = output.filter(item => item.row.group === note.afterId);
      if (grouped.length) index = output.indexOf(grouped[grouped.length - 1]!);
    }
    if (index === undefined) { orphan.push(note); continue; }
    const list = after.get(index);
    if (list) list.push(note); else after.set(index, [note]);
  }
  if (start.length || after.size || orphan.length) changed = true;
  if (!changed) return messages;

  const result: any[] = [];
  const noteMessage = (note: StructuralNote) => ({ role: "user", content: `[note] ${note.text}` });
  for (const note of start) result.push(noteMessage(note));
  output.forEach((item, index) => {
    result.push(item.message);
    for (const note of after.get(index) ?? []) result.push(noteMessage(note));
  });
  for (const note of orphan) result.push(noteMessage(note));
  return result;
}

type BranchFacts = {
  structural: StructuralState;
  rows: Located[];
  byId: Map<string, Located>;
  byGroup: Map<string, Located[]>;
  byTool: Map<string, Located[]>;
};

function branchFacts(branch: readonly any[], edits: Map<string, string>): BranchFacts {
  const structural = readStructural(branch);
  const messages = branchMessageList(branch);
  const rows = locateMessages(messages, branch);
  const byId = new Map<string, Located>();
  const byGroup = new Map<string, Located[]>();
  const byTool = new Map<string, Located[]>();
  for (const row of rows) {
    if (row.realId && !byId.has(row.realId)) byId.set(row.realId, row);
    const group = byGroup.get(row.group) ?? [];
    group.push(row); byGroup.set(row.group, group);
    if (isResult(row.message)) {
      const list = byTool.get(row.message.toolCallId) ?? [];
      list.push(row); byTool.set(row.message.toolCallId, list);
    }
  }
  return { structural, rows, byId, byGroup, byTool };
}

function visibleAt(row: Located, edits: Map<string, string>, structural: StructuralState): string {
  if (isResult(row.message)) return edits.get(row.message.toolCallId) ?? textOf(row.message);
  const edit = structural.textEdits.find(item => item.id === row.entryId);
  return edit?.replacement ?? messageParts(row.message).text;
}

function statMatches(path: string, expected: { size: number; mtimeMs: number }): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink() && stat.size === expected.size && Math.abs(stat.mtimeMs - expected.mtimeMs) < 1;
  } catch {
    return false;
  }
}
export function adoptTranscript(opts: { path: string; lastDoc: TranscriptDoc; scope: TranscriptScope; branch: readonly unknown[]; edits: Map<string, string>; writtenStat?: { size: number; mtimeMs: number } }): AdoptResult {
  const { path, lastDoc, scope, branch, edits, writtenStat } = opts;
  // Stat fast path: when size and mtimeMs still match the plugin's own last
  // write, the file is exactly that write; skip read+parse+hash.
  if (writtenStat && statMatches(path, writtenStat)) return { status: "unchanged", journal: [] };
  const changes = readTranscriptChanges(path, lastDoc, scope);
  const skipped = changes.ignored?.length ? { ignored: changes.ignored } : {};
  if (changes.status !== "changed") return { status: changes.status, ...(changes.reason ? { reason: changes.reason } : {}), ...skipped, journal: [] };

  const facts = branchFacts(branch, edits);
  const lastById = new Map<string, TranscriptEntry>();
  for (const entry of lastDoc.entries) if (entry.role !== "note") lastById.set(entry.id, entry);

  for (const edit of changes.toolEdits) {
    const rows = (facts.byTool.get(edit.id) ?? []).filter(row => isResult(row.message));
    if (rows.length !== 1) return { status: "rejected", reason: `Tool result ${edit.id} is missing or ambiguous on the current branch.`, journal: [] };
    const row = rows[0]!;
    if (!textOnly(row.message)) return { status: "rejected", reason: `Tool result ${edit.id} is not text-only.`, journal: [] };
    const before = lastById.get(edit.id);
    if (!before || before.role !== "toolResult") return { status: "rejected", reason: `Tool result ${edit.id} is not present in the previous transcript.`, journal: [] };
    const current = visibleAt(row, edits, facts.structural);
    if (current !== before.text) return { status: "rejected", reason: `Tool result ${edit.id} changed since the transcript was built; rebuild it.`, journal: [] };
    if (edit.replacement !== null) {
      const marker = markerFor(edit.id);
      const journalCompatible = edit.replacement === marker || edit.replacement.startsWith(`${marker}\n`);
      if (!journalCompatible || edit.replacement.length >= current.length) return { status: "rejected", reason: `Tool result ${edit.id} does not have a shorter marker-prefixed replacement.`, journal: [] };
    }
  }

  for (const edit of changes.textEdits ?? []) {
    const row = facts.byId.get(edit.id);
    if (!row) return { status: "rejected", reason: `Entry ${edit.id} is missing or ambiguous on the current branch.`, journal: [] };
    const role = roleFor(row.message);
    if (role !== "user" && role !== "assistant") return { status: "rejected", reason: `Entry ${edit.id} is not a user or assistant message.`, journal: [] };
    if (role === "assistant" && protectedAssistant(row.message)) return { status: "rejected", reason: `Assistant entry ${edit.id} carries thinking/signature data.`, journal: [] };
    const before = lastById.get(edit.id);
    if (!before || before.text === null || edit.replacement.length >= before.text.length) return { status: "rejected", reason: `Entry ${edit.id} must be shortened.`, journal: [] };
    const current = visibleAt(row, edits, facts.structural);
    if (current !== before.text) return { status: "rejected", reason: `Entry ${edit.id} changed since the transcript was built; rebuild it.`, journal: [] };
  }

  for (const group of changes.omitGroups) {
    if (!facts.byGroup.has(group) && !lastDoc.entries.some(entry => entry.group === group)) return { status: "rejected", reason: `Unknown group ${group}.`, journal: [] };
  }
  for (const group of changes.restoreGroups) {
    const rows = facts.byGroup.get(group);
    if (!rows?.length) return { status: "rejected", reason: `Cannot restore group ${group}: it is no longer on the current branch.`, journal: [] };
  }

  const knownAnchors = new Set<string>();
  for (const row of facts.rows) { knownAnchors.add(row.entryId); knownAnchors.add(row.group); }
  if (lastDoc.entries.some(entry => entry.role === "note" && entry.id)) for (const entry of lastDoc.entries) if (entry.role === "note") knownAnchors.add(entry.id);
  for (const note of changes.notes) {
    if (note.afterId !== null && !knownAnchors.has(note.afterId)) return { status: "rejected", reason: `Note anchor ${note.afterId} is not on the current branch.`, journal: [] };
  }

  const journal: { entryType: string; payload: any }[] = [];
  if (changes.toolEdits.length) {
    journal.push({ entryType: BATCH_ENTRY, payload: { edits: changes.toolEdits.map(({ id, replacement }): Edit => ({ id, replacement })) } });
  }
  const payload: any = {};
  if (changes.omitGroups.length) payload.omitGroups = changes.omitGroups;
  if (changes.restoreGroups.length) payload.restoreGroups = changes.restoreGroups;
  if (changes.notesChanged) {
    payload.notes = changes.notes.map(note => ({ ...(note.id ? { id: note.id } : {}), afterId: note.afterId, text: note.text }));
    for (const id of changes.noteDrops ?? []) payload.notes.push({ id, afterId: null, text: null });
  }
  if (changes.textEdits?.length) payload.textEdits = changes.textEdits;
  if (Object.keys(payload).length) journal.push({ entryType: TRANSCRIPT_ENTRY, payload });
  return { status: journal.length ? "changed" : "unchanged", ...skipped, journal };
}
