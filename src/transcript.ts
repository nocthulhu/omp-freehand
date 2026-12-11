import { createHash, randomUUID } from "node:crypto";
import type { Hash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { BATCH_ENTRY } from "./common.ts";
import type { Edit } from "./common.ts";
import { digest, isResult, markerFor, textOf, textOnly } from "./context.ts";
import { transcriptOverlayRecords } from "./transcript-journal.ts";
import { assessCleanupEconomics, cacheIsCold, cachePrices, textTokens } from "./context-economics.ts";
import type { CleanupEconomics } from "./context-economics.ts";
// The live transcript holds the whole visible conversation, unlike the bounded
// 1 MiB export workspace, so long sessions need a larger ceiling.
const MAX_TRANSCRIPT_FILE_BYTES = 32 * 1024 * 1024;
// A separate, replayable structural journal. Tool-result text remains in the
// existing BATCH_ENTRY journal so every saved change stays independently
// reversible and compatible with existing overlays.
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

// Per-session incremental state. It is intentionally not persisted: the file
// and branch journal remain the source of truth.
export type TranscriptBuildCache = {
  scope: TranscriptScope;
  instructions: string;
  entries: TranscriptEntry[];
  compact: string[];
  pretty: string[];
  states: Hash[];
};
export type TranscriptBuildOptions = { cache?: TranscriptBuildCache; incremental?: boolean };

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
type EntrySerialization = { id: string; role: TranscriptRole; group: string; editable: boolean; text: string | null; tool: string | undefined; images: number | undefined; compact: string; pretty: string };
const serializedEntries = new WeakMap<TranscriptEntry, EntrySerialization>();
type DocParts = { scope: TranscriptScope; instructions: string; entries: TranscriptEntry[]; compact: string[]; pretty: string[]; hash: string };
const docParts = new WeakMap<TranscriptDoc, DocParts>();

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

export type TranscriptJournalEntry = { entryType: string; payload: Record<string, unknown> };
export type AdoptResult = {
  status: "unchanged" | "changed" | "rejected";
  reason?: string;
  ignored?: string[];
  journal: TranscriptJournalEntry[];
  // Exact inverse of a changed adoption, ready to append when the provider
  // rejects the very next request.
  revert?: TranscriptJournalEntry[];
  changes?: TranscriptChanges;
};
type BranchEntry = { id: string; message: unknown; index: number; key: string | null };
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

function entryKey(message: unknown): string | null {
  try { return JSON.stringify(message); } catch { return null; }
}
const messageKeyCache = new WeakMap<object, { role: unknown; content: unknown; stopReason: unknown; key: string | null }>();
function cachedEntryKey(message: unknown): string | null {
  if (!message || typeof message !== "object") return entryKey(message);
  const record = message as { role?: unknown; content?: unknown; stopReason?: unknown };
  const cached = messageKeyCache.get(message);
  if (cached && cached.role === record.role && cached.content === record.content && cached.stopReason === record.stopReason) return cached.key;
  const key = entryKey(message);
  messageKeyCache.set(message, { role: record.role, content: record.content, stopReason: record.stopReason, key });
  return key;
}

function branchEntries(branch: readonly any[]): { entries: BranchEntry[]; counts: Map<string, number> } {
  const entries: BranchEntry[] = [];
  const counts = new Map<string, number>();
  branch.forEach((entry, index) => {
    if (entry?.type !== "message" || !entry.message || typeof entry.message !== "object") return;
    if (typeof entry.id !== "string" || !entry.id.length) return;
    counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
    entries.push({ id: entry.id, message: entry.message, index, key: null });
  });
  return { entries, counts };
}

function branchMessageList(branch: readonly any[]): any[] {
  return branch.filter(e => e?.type === "message" && e.message && typeof e.message === "object").map(e => e.message);
}

function locateMessages(messages: readonly any[], branch: readonly any[]): Located[] {
  const { entries, counts } = branchEntries(branch);
  const byObject = new Map<any, BranchEntry[]>();
  for (const entry of entries) {
    const list = byObject.get(entry.message);
    if (list) list.push(entry); else byObject.set(entry.message, [entry]);
  }
  // Key matching is only needed for cloned messages. Build it on the first
  // miss so a normal append-only request never re-serializes history.
  let byKey: Map<string, BranchEntry[]> | null = null;
  const keyIndex = (): Map<string, BranchEntry[]> => {
    if (byKey) return byKey;
    byKey = new Map();
    for (const entry of entries) {
      const key = entry.key ??= cachedEntryKey(entry.message);
      if (!key) continue;
      const list = byKey.get(key);
      if (list) list.push(entry); else byKey.set(key, [entry]);
    }
    return byKey;
  };
  const used = new Set<BranchEntry>();
  const rows: Located[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    let chosen: BranchEntry | null = null;
    const candidates: BranchEntry[] = [];
    if (message && typeof message === "object") {
      for (const entry of byObject.get(message) ?? []) candidates.push(entry);
      if (!candidates.length) {
        const key = cachedEntryKey(message);
        if (key) for (const entry of keyIndex().get(key) ?? []) candidates.push(entry);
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

// A message the host added without its own session entry is located by position
// ("pos:N"). Positions shift when the host rebuilds context (compaction, notes-backed
// rollover, injected notes), so an omission keyed by position could later remove an
// unrelated message such as OMP's context notes. Such groups are never omitted.
const isPositionalGroup = (group: string): boolean => group.startsWith("g:pos:");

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
  if (cached && cached.entryId === row.entryId && cached.group === row.group && cached.role === role &&
    cached.editable === editable && cached.scope === scope && cached.replacement === replacement &&
    cached.content === content && cached.contentLength === contentLength && cached.tool === tool && cached.images === images) return cached.entry;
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
    projections.set(message, { entryId: row.entryId, group: row.group, role, editable, scope, replacement, content, contentLength, tool, images, entry });
  }
  return entry;
}

function makeNoteEntry(note: StructuralNote): TranscriptEntry {
  const key = `${note.id}\u0000${note.text}`;
  const cached = noteEntries.get(key);
  if (cached) return cached;
  const entry: TranscriptEntry = { id: note.id, role: "note", group: "note", editable: true, text: note.text };
  if (noteEntries.size >= 512) noteEntries.clear();
  noteEntries.set(key, entry);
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

function docPrefix(scope: TranscriptScope, instructions: string): string {
  return `{"version":1,"scope":${JSON.stringify(scope)},"instructions":${JSON.stringify(instructions)},"entries":[`;
}

function entrySerialization(entry: TranscriptEntry): EntrySerialization {
  const cached = serializedEntries.get(entry);
  if (cached && cached.id === entry.id && cached.role === entry.role && cached.group === entry.group &&
    cached.editable === entry.editable && cached.text === entry.text && cached.tool === entry.tool && cached.images === entry.images) return cached;
  const compact = JSON.stringify(entry);
  const pretty = JSON.stringify(entry, null, 2).split("\n").map(line => `    ${line}`).join("\n");
  const record: EntrySerialization = { id: entry.id, role: entry.role, group: entry.group, editable: entry.editable, text: entry.text, tool: entry.tool, images: entry.images, compact, pretty };
  serializedEntries.set(entry, record);
  return record;
}

// SHA-256 over exactly the JSON.stringify shape used by docHash(). The hash
// state is snapshotted after every entry, so an unchanged prefix is hashed
// once and reused when later turns append entries.
function hashEntries(scope: TranscriptScope, instructions: string, entries: TranscriptEntry[], compact: string[], cache?: TranscriptBuildCache): { hash: string; states: Hash[] } {
  const prefix = docPrefix(scope, instructions);
  let start = 0;
  let states: Hash[] = [];
  let h: Hash;
  if (cache && cache.scope === scope && cache.instructions === instructions && Array.isArray(cache.entries) && cache.entries.length > 0 && Array.isArray(cache.states) && cache.states.length > 0) {
    const max = Math.min(cache.entries.length, entries.length);
    while (start < max && cache.entries[start] === entries[start]) start++;
  }
  if (start > 0 && cache && Array.isArray(cache.states) && cache.states.length > start) {
    states = cache.states.slice(0, start + 1);
    h = states[start]!.copy();
  } else {
    start = 0;
    h = createHash("sha256").update(prefix);
    states = [h.copy()];
  }
  for (let index = start; index < entries.length; index++) {
    if (index > 0) h.update(",");
    h.update(compact[index]!);
    states.push(h.copy());
  }
  return { hash: h.copy().update("]}").digest("hex"), states };
}

function transcriptOutput(doc: TranscriptDoc, hash: string, pretty: string[]): string {
  const head = `{\n  "version": ${doc.version},\n  "scope": ${JSON.stringify(doc.scope)},\n  "instructions": ${JSON.stringify(doc.instructions)},\n  "entries": [`;
  const body = pretty.length ? `\n${pretty.join(",\n")}\n  ]` : "]";
  return `${head}${body},\n  "hash": ${JSON.stringify(hash)}\n}\n`;
}

export type CacheEditInputs = {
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
};
export type CacheEditDecision = {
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
    if (group) group.push(index); else indexByGroup.set(entry.group, [index]);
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
    for (const entry of entries) if (entry.role === "note") indexes.push(indexById.get(entry.id)!);
    for (const note of input.changes.notes) {
      if (!note.id || indexById.has(note.id)) continue;
      const anchor = note.afterId === null ? -1 : indexById.get(note.afterId);
      indexes.push(anchor === undefined ? 0 : anchor + 1);
    }
  }
  const earliest = indexes.length ? Math.min(...indexes) : null;
  // Tokens this batch removes from each entry, capped at the entry's own
  // tokens. The tail T is what remains after the earliest edited entry once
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
  for (const group of input.changes.omitGroups) for (const index of indexByGroup.get(group) ?? []) removeFrom(index, textTokens(entries[index]!.text));
  if (input.changes.notesChanged) {
    const current = new Map(input.changes.notes.filter(note => note.id).map(note => [note.id!, note.text]));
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
      if (index > earliest) tailTokens += Math.max(0, tokens - (removedByIndex.get(index) ?? 0));
    }
  }
  const prices = cachePrices({ input: input.inputCost, cacheRead: input.cacheReadCost, cacheWrite: input.cacheWriteCost });
  const cold = cacheIsCold({ model: input.model, lastModel: input.lastModel, lastRequestAt: input.lastRequestAt, now: input.now });
  const economics = assessCleanupEconomics({ removedTokens, tailTokens, prices, cold, requestsSoFar: input.requestsSoFar });
  const reason: CacheEditDecision["reason"] =
    economics.reason === "cold-cache" ? "cold-cache"
    : economics.reason === "tail-small" ? "last-8k"
    : economics.reason === "not-yet" ? "deferred"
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

export function buildTranscript(messages: any[], branch: readonly any[], edits: Map<string, string>, structural: StructuralState, scope: TranscriptScope, options: TranscriptBuildOptions = {}): TranscriptDoc {
  if (scope !== "safe" && scope !== "full") throw new Error("Transcript scope must be safe or full");
  const cache = options.incremental === false ? undefined : options.cache;
  const state = normalizeStructural(structural);
  const textMap = textEditMap(state);
  const rows = locateMessages(messages, branch);
  const omitted = new Set(state.omitGroups.filter(group => !isPositionalGroup(group)));
  const entries: TranscriptEntry[] = [];
  const usedNoteIds = new Set<string>();
  for (const row of rows) {
    if (omitted.has(row.group)) continue;
    const entry = makeEntry(row, scope, edits, textMap);
    if (entry) entries.push(entry);
  }
  for (const entry of entries) usedNoteIds.add(entry.id);
  const notes = state.notes.map((note, index) => ({ ...note, id: normalizedNoteId(note, note.afterId, note.text, index, usedNoteIds) }));
  const withNotes = placeNotes(entries, notes, entry => entry.id, makeNoteEntry);
  const instructions = scope === "safe"
    ? "Edit text to shorten; set a toolResult text to null to drop it. Delete every entry in a group to omit that group. Add {role:'note', text:'...'} entries to insert notes. User and assistant text is read-only in safe scope. Never change ids, roles or real-message order; invalid edits are rejected whole. Edits that would not make a short result shorter are ignored. The hash field is informational; do not update it."
    : "Edit text to shorten; set a toolResult text to null to drop it. Delete every entry in a group to omit that group; add its complete entries to restore it. Add {role:'note', text:'...'} entries to insert notes; notes may be moved. User and assistant text may be shortened unless the assistant carries thinking/signature data. Never change ids, roles or real-message order; invalid edits are rejected whole. Edits that would not make a short result shorter are ignored. The hash field is informational; do not update it.";
  const compact = withNotes.map(entry => entrySerialization(entry).compact);
  const pretty = withNotes.map((entry, index) => cache?.entries?.[index] === entry && cache?.pretty?.[index] ? cache.pretty[index] : entrySerialization(entry).pretty);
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
    if (list) list.push(entry); else manifest.set(entry.group, [entry]);
  }
  Object.defineProperty(base, KNOWN_GROUPS, { value: manifest, enumerable: false, configurable: true });
  return base;
}

export function writeTranscriptFile(path: string, doc: TranscriptDoc, opts?: { previousHash?: string }): string {
  if (typeof path !== "string" || !path.length) throw new Error("A transcript path is required");
  if (!doc || doc.version !== TRANSCRIPT_VERSION || (doc.scope !== "safe" && doc.scope !== "full") || !Array.isArray(doc.entries)) throw new Error("Invalid transcript document");
  // A built document carries its per-entry serialization. Reuse it only while
  // the exact entries array, hash and envelope are unchanged.
  const parts = docParts.get(doc);
  let hash: string;
  let pretty: string[];
  if (parts && doc.hash === parts.hash && parts.scope === doc.scope && parts.instructions === doc.instructions && parts.entries === doc.entries && parts.entries.length === doc.entries.length) {
    hash = parts.hash;
    pretty = parts.pretty;
  } else {
    const compact = doc.entries.map(entry => entrySerialization(entry).compact);
    hash = digest(`${docPrefix(doc.scope, doc.instructions)}${compact.join(",")}]}`);
    pretty = doc.entries.map(entry => entrySerialization(entry).pretty);
  }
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
  const output = transcriptOutput(doc, hash, pretty);
  if (byteSize(output) > MAX_TRANSCRIPT_FILE_BYTES) throw new Error("Transcript exceeds the 32 MiB limit");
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

type NoteAnchors = { notes: TranscriptNoteChange[]; ids: string[]; byId: Map<string, TranscriptNoteChange & { id: string }> };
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

// Preflight shared by every planner. Scope and previous-document checks run
// before any file or text is inspected, so every caller gets the same reasons.
function transcriptPreflight(lastDoc: TranscriptDoc, scope: TranscriptScope): string | null {
  if (scope !== "safe" && scope !== "full") return "Transcript scope must be safe or full.";
  if (!lastDoc || lastDoc.version !== TRANSCRIPT_VERSION || !Array.isArray(lastDoc.entries)) return "The previous transcript document is invalid.";
  if (lastDoc.scope !== scope) return `Transcript scope changed: previous document is ${String(lastDoc.scope)}, requested ${scope}. Rebuild the transcript.`;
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
function indexPreviousDoc(lastDoc: TranscriptDoc): PreviousDoc | string {
  const byId = new Map<string, TranscriptEntry>();
  const groups = new Map<string, TranscriptEntry[]>();
  const order: string[] = [];
  for (const entry of lastDoc.entries) {
    if (!entry || typeof entry !== "object" || !validId(entry.id)) return "The previous transcript has an invalid entry id.";
    if (entry.role === "note") continue;
    if (entry.role !== "user" && entry.role !== "assistant" && entry.role !== "toolResult") return "The previous transcript has an invalid role.";
    if (byId.has(entry.id)) return `The previous transcript has a duplicate id: ${entry.id}.`;
    byId.set(entry.id, entry);
    order.push(entry.id);
    if (typeof entry.group !== "string" || !entry.group.length) return `The previous transcript entry ${entry.id} has no group.`;
    const group = groups.get(entry.group);
    if (group) group.push(entry); else groups.set(entry.group, [entry]);
  }
  return { byId, groups, order, notes: noteAnchors(lastDoc.entries) };
}

export function readTranscriptChanges(path: string, lastDoc: TranscriptDoc, scope: TranscriptScope): TranscriptChanges {
  const preflight = transcriptPreflight(lastDoc, scope);
  if (preflight) return rejected(preflight);
  let stat;
  try { stat = lstatSync(path); } catch (e: any) {
    return rejected(e?.code === "ENOENT" ? "The transcript file no longer exists." : `Cannot inspect the transcript file: ${String(e?.message ?? e)}`);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return rejected("Expected a regular transcript file, not a symlink or directory.");
  if (stat.size > MAX_TRANSCRIPT_FILE_BYTES) return rejected("Transcript exceeds the 32 MiB limit.");
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch (e: any) { return rejected(`Cannot read the transcript file: ${String(e?.message ?? e)}`); }
  return planTranscriptText(raw, lastDoc, scope);
}

// The one parser and validator for transcript JSON. The file path and the
// in-memory path both come through here, so their accept and reject rules match.
function planTranscriptText(text: string, lastDoc: TranscriptDoc, scope: TranscriptScope): TranscriptChanges {
  const preflight = transcriptPreflight(lastDoc, scope);
  if (preflight) return rejected(preflight);
  if (typeof text !== "string") return rejected("Transcript text must be a string.");
  const raw = text.replace(/^\uFEFF/, "");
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

  const indexed = indexPreviousDoc(lastDoc);
  if (typeof indexed === "string") return rejected(indexed);
  const { byId: lastById, groups: lastGroups, order: lastOrder, notes: lastNotes } = indexed;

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
    if (present.length === 0) {
      if (isPositionalGroup(group)) return rejected(`Group ${group} has no stable id (the host added it without a session entry), so it cannot be omitted; keep its entries.`);
      omitGroups.push(group);
      continue;
    }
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
  // A custom overlay transaction expands into its projection parts; a legacy
  // entry is its own record, and a state marker yields no records at all.
  for (const branchEntry of branch) for (const entry of transcriptOverlayRecords(branchEntry)) {
    if (entry?.type !== "custom" || entry.customType !== TRANSCRIPT_ENTRY || !entry.data || typeof entry.data !== "object") continue;
    const data = entry.data as any;
    if (Array.isArray(data.omitGroups)) for (const group of data.omitGroups) if (typeof group === "string" && group.length) { omitted.add(group); restored.delete(group); }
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
  const omitted = new Set(state.omitGroups.filter(group => !restored.has(group) && !isPositionalGroup(group)));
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
  return adoptChanges(readTranscriptChanges(path, lastDoc, scope), lastDoc, branch, edits);
}

// The one planner every adopter uses (file, in-memory draft, range summary). It
// checks a planned change set against the live branch and returns the forward
// journal together with its exact inverse.
function adoptChanges(changes: TranscriptChanges, lastDoc: TranscriptDoc, branch: readonly unknown[], edits: Map<string, string>, known?: BranchFacts): AdoptResult {
  const skipped = changes.ignored?.length ? { ignored: changes.ignored } : {};
  if (changes.status !== "changed") return { status: changes.status, ...(changes.reason ? { reason: changes.reason } : {}), ...skipped, journal: [] };

  const facts = known ?? branchFacts(branch, edits);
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

  const journal: TranscriptJournalEntry[] = [];
  if (changes.toolEdits.length) {
    journal.push({ entryType: BATCH_ENTRY, payload: { edits: changes.toolEdits.map(({ id, replacement }): Edit => ({ id, replacement })) } });
  }
  const payload: Record<string, unknown> = {};
  if (changes.omitGroups.length) payload.omitGroups = changes.omitGroups;
  if (changes.restoreGroups.length) payload.restoreGroups = changes.restoreGroups;
  if (changes.notesChanged) {
    const notes: Record<string, unknown>[] = changes.notes.map(note => ({ ...(note.id ? { id: note.id } : {}), afterId: note.afterId, text: note.text }));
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
      const replacement = typeof before?.text === "string" && (before.text === marker || before.text.startsWith(`${marker}\n`)) ? before.text : null;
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
    undo.textEdits = changes.textEdits.map(edit => {
      const previous = facts.structural.textEdits.find(item => item.id === edit.id);
      return { id: edit.id, replacement: previous ? previous.replacement : null };
    });
  }
  if (Object.keys(undo).length) revert.push({ entryType: TRANSCRIPT_ENTRY, payload: undo });
  return { status: "changed", ...skipped, journal, changes, revert };
}

// In-memory drafts and range summaries use the file path's parser and planner
// (adoptChanges) and its overlay, so one set of rules judges every adoption.
export type TranscriptRangeOptions = {
  lastDoc: TranscriptDoc;
  scope: TranscriptScope;
  branch: readonly unknown[];
  edits: Map<string, string>;
  firstGroup: string;
  lastGroup: string;
  summary: string;
};

export function prepareTranscriptEdit(opts: { text: string; lastDoc: TranscriptDoc; scope: TranscriptScope; branch: readonly unknown[]; edits: Map<string, string> }): AdoptResult {
  const { text, lastDoc, scope, branch, edits } = opts;
  return adoptChanges(planTranscriptText(text, lastDoc, scope), lastDoc, branch, edits);
}

// Replaces an inclusive run of whole, complete groups with one reversible note.
// The groups are omitted, the note keeps their ordinal place, and nothing else
// (existing notes, raw messages, native rows) is rewritten.
export function prepareTranscriptRange(opts: TranscriptRangeOptions): AdoptResult {
  const { lastDoc, scope, branch, edits } = opts;
  const preflight = transcriptPreflight(lastDoc, scope);
  if (preflight) return { status: "rejected", reason: preflight, journal: [] };
  const facts = branchFacts(branch, edits);
  return adoptChanges(planGroupRange(opts, facts), lastDoc, branch, edits, facts);
}

// Branch entries that never reach the provider context; a range may span them.
const CONTEXT_INERT_BRANCH_TYPES: Record<string, true> = { custom: true, label: true, model_change: true, thinking_level_change: true, session_info: true };

// Image, non-text and provider-private content cannot become summary text: the
// provider still needs it, or the summary would re-expose private data.
function unsummarizable(message: Record<string, unknown>): string | null {
  if (message.providerPayload != null) return "carries provider-private payload";
  for (const key of Object.keys(message)) {
    if (key !== "content" && /signature|thinking/i.test(key) && message[key] != null) return "carries signed or thinking data";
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
    if (type === "thinking" || type === "redactedThinking" || hasSignature(block)) return "carries signed or thinking data";
    return `contains a non-text ${String(type)} block`;
  }
  return null;
}

function planGroupRange(opts: TranscriptRangeOptions, facts: BranchFacts): TranscriptChanges {
  const { lastDoc, branch, edits, firstGroup, lastGroup, summary } = opts;
  if (!validId(firstGroup) || !validId(lastGroup)) return rejected("Range bounds must be non-empty group ids.");
  if (isPositionalGroup(firstGroup) || isPositionalGroup(lastGroup)) return rejected("A positional group has no stable id (the host added it without a session entry), so it cannot be summarized.");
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
    return rejected(facts.byGroup.has(missing) ? `Group ${missing} is already omitted from the previous transcript; rebuild it.` : `Unknown group ${missing}.`);
  }
  if (!head.contiguous || !tail.contiguous) return rejected("Range bounds must be whole groups; a note or other entry splits one of them.");
  const start = head.first;
  const end = tail.last;
  if (start > end) return rejected(`The range is reversed: ${firstGroup} comes after ${lastGroup}.`);

  // The span may hold no note, and every group inside it must lie wholly inside it.
  const groups: string[] = [];
  const members = new Map<string, TranscriptEntry[]>();
  for (let index = start; index <= end; index++) {
    const entry = entries[index]!;
    if (entry.role === "note") return rejected("An existing note sits inside the range; move or remove it before summarizing.");
    const list = members.get(entry.group);
    if (list) list.push(entry);
    else { members.set(entry.group, [entry]); groups.push(entry.group); }
  }
  for (const group of groups) {
    const span = spans.get(group)!;
    if (isPositionalGroup(group)) return rejected(`Positional group ${group} cannot be summarized.`);
    if (!span.contiguous || span.first < start || span.last > end) return rejected(`Group ${group} extends beyond the range; a range must contain whole groups.`);
  }

  // The live branch must still hold each group exactly as the previous document shows it.
  const omitted = new Set(facts.structural.omitGroups);
  const rowsByGroup = new Map<string, Located[]>();
  const rangeRows: Located[] = [];
  let chars = 0;
  for (const group of groups) {
    if (omitted.has(group)) return rejected(`Group ${group} is already omitted on the current branch; rebuild the transcript.`);
    const docEntries = members.get(group)!;
    const rows = facts.byGroup.get(group) ?? [];
    const byId = new Map<string, Located>();
    for (const row of rows) byId.set(row.entryId, row);
    if (rows.length !== docEntries.length || byId.size !== rows.length) return rejected(`Group ${group} changed since the transcript was built; rebuild it.`);
    const ordered: Located[] = [];
    for (const entry of docEntries) {
      const row = byId.get(entry.id);
      if (!row || row.group !== group || visibleAt(row, edits, facts.structural) !== entry.text) return rejected(`Entry ${entry.id} changed since the transcript was built; rebuild it.`);
      ordered.push(row);
      chars += (entry.text ?? "").length;
    }
    rowsByGroup.set(group, ordered);
    rangeRows.push(...ordered);
  }
  for (const row of rangeRows) {
    if (!row.entry || row.realId === null) return rejected(`Entry ${row.entryId} has no stable session entry; it cannot be summarized.`);
    const role = roleFor(row.message);
    if (!role) return rejected(`Entry ${row.entryId} is not a transcript message; it cannot be summarized.`);
    const problem = unsummarizable(row.message);
    if (problem) return rejected(`Entry ${row.entryId} ${problem}; it cannot be summarized.`);
    if (role === "assistant" && protectedAssistant(row.message)) return rejected(`Assistant entry ${row.entryId} carries signed reasoning or provider data; it cannot be summarized.`);
    if (role === "toolResult" && !textOnly(row.message)) return rejected(`Tool result ${row.entryId} is not text-only; it cannot be summarized.`);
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
      if (!call) return rejected(`Tool result ${id} is orphaned: its call is not in the same group, so it cannot be summarized.`);
      if (call.index > row.index) return rejected(`Tool result ${id} precedes its call; it cannot be summarized.`);
      answers.set(id, (answers.get(id) ?? 0) + 1);
    }
    for (const [id, call] of calls) {
      if (call.count !== 1) return rejected(`Tool call ${id} is duplicated; duplicate tool pairs cannot be summarized.`);
      if ((answers.get(id) ?? 0) !== 1) return rejected(`Tool call ${id} needs exactly one result in its group; partial, dangling or duplicate pairs cannot be summarized.`);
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
    if (row.index >= latest.index) return rejected(`Entry ${row.entryId} belongs to the current user turn; the active turn cannot be summarized.`);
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
      if (!row) return rejected("A host message sits inside the range, so the range is not contiguous; it cannot be summarized.");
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
  const stateById = new Map(stateNotes.map(note => [note.id, note] as const));
  for (const note of derived) {
    const state = note.id ? stateById.get(note.id) : undefined;
    if (!note.id || !state || state.text !== note.text) return rejected(stale);
    const anchorAt = note.afterId === null ? -1 : (positionOf.get(note.afterId) ?? -1);
    if (anchorAt >= start && anchorAt <= end) return rejected(`Existing note ${note.id} is anchored inside the range; summarizing it would move the note.`);
    const liveAt = state.afterId === null ? -1 : (positionOf.get(state.afterId) ?? spans.get(state.afterId)?.last);
    if (liveAt !== undefined && liveAt !== anchorAt) return rejected(`Existing note ${note.id} moved since the transcript was built; rebuild it.`);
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
  const taken = new Set<string>([...positionOf.keys(), ...derived.map(note => note.id ?? ""), ...stateNotes.map(note => note.id)]);
  let id = `note:${digest(`range\u0000${afterId ?? ""}\u0000${groups.join("\u0001")}\u0000${text}`).slice(0, 16)}`;
  for (let attempt = 1; taken.has(id); attempt++) id = `note:${digest(`range\u0000${id}\u0000${attempt}`).slice(0, 16)}`;
  // Existing notes are restated exactly as the live branch holds them (same
  // anchors, same order), so the journal changes nothing about them; the new
  // note is appended and therefore lands after any note sharing its anchor.
  const notes: TranscriptNoteChange[] = [
    ...stateNotes.map(note => ({ id: note.id, afterId: note.afterId, text: note.text })),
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
