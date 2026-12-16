// Versioned OMP custom-entry envelope for Freehand transcript overlay changes.
// A commit entry carries a complete forward change (journal) and its exact inverse
// (revert), so one appended entry lands the whole change or nothing. Later markers
// are appended, never rewritten: "settle" records acceptance, and "rollback" carries
// the recorded inverse back into the overlay. Direct overlay entries pass through.
import { randomUUID } from "node:crypto";

import { BATCH_ENTRY, ENTRY } from "./common.ts";
import type { TranscriptJournalEntry } from "./transcript.ts";

export const TRANSCRIPT_TRANSACTION_ENTRY = "local.omp-freehand.transcript-transaction.v1";
const TRANSCRIPT_TRANSACTION_VERSION = 1;

// Equal to transcript.ts TRANSCRIPT_ENTRY. Kept as a literal because transcript.ts
// imports context.ts, which imports this module; a runtime import would form a cycle.
const TRANSCRIPT_OVERLAY_ENTRY = "omp-freehand-transcript";

export type TranscriptTransactionStatus = "pending" | "accepted" | "review-only";
export type TranscriptRecovery = {
  id: string;
  status: TranscriptTransactionStatus;
  reason?: string;
  inverse?: TranscriptJournalEntry[];
};
export type TranscriptOverlayRecord = { type: "custom"; customType: string; data: unknown };

type Commit = {
  kind: "commit";
  id: string;
  owner: string;
  journal: TranscriptJournalEntry[];
  revert: TranscriptJournalEntry[];
};
type Rollback = { kind: "rollback"; id: string; owner: string; revert: TranscriptJournalEntry[] };
type Settle = { kind: "settle"; id: string; owner: string };
type Envelope = Commit | Rollback | Settle;
type ScanKind = "cut" | "overlay" | "envelope" | "other";

const NO_PARTS: readonly TranscriptOverlayRecord[] = Object.freeze([]);
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_OWNER_LENGTH = 512;
const FOREIGN_REASON = "written by another owner or forked session; review manually";
const SUPERSEDED_REASON = "a later overlay edit superseded it; review manually";
const NOT_REVERSIBLE_REASON = "no recorded inverse; cannot roll back automatically";

// Only candidates issued here can roll back, and only in the exact shape issued.
const issued = new WeakMap<object, { owner: string; snapshot: string }>();
// At most one rollback per owner and transaction in this process, so a repeated
// confirmation cannot apply the same inverse twice.
const emitted = new Set<string>();

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const validOwner = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_OWNER_LENGTH;
const validTransactionId = (value: unknown): value is string => typeof value === "string" && ID_PATTERN.test(value);
const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).every((key) => keys.includes(key));
// Composite key. Transaction ids never contain ":", so the pair stays unambiguous.
const ackKey = (owner: string, id: string): string => `${id}:${owner}`;

function isOverlayType(type: unknown): boolean {
  switch (type) {
    case ENTRY:
    case BATCH_ENTRY:
    case TRANSCRIPT_OVERLAY_ENTRY:
      return true;
    default:
      return false;
  }
}

// Recovery-scan classification. Cuts are a /clear boundary or an OMP compaction.
function scanKind(entry: Record<string, unknown>): ScanKind {
  switch (entry.type) {
    case "reset_boundary":
    case "compaction":
      return "cut";
    case "custom":
      if (entry.customType === TRANSCRIPT_TRANSACTION_ENTRY) return "envelope";
      return isOverlayType(entry.customType) ? "overlay" : "other";
    default:
      return "other";
  }
}

function validEdit(value: unknown): boolean {
  return (
    isObject(value) &&
    onlyKeys(value, ["id", "replacement"]) &&
    typeof value.id === "string" &&
    (typeof value.replacement === "string" || value.replacement === null)
  );
}
function validRecord(value: unknown): value is TranscriptJournalEntry {
  if (!isObject(value) || !onlyKeys(value, ["entryType", "payload"])) return false;
  const { entryType, payload } = value;
  if (typeof entryType !== "string" || !isOverlayType(entryType) || !isObject(payload)) return false;
  if (entryType === ENTRY) return validEdit(payload);
  if (entryType === BATCH_ENTRY) return Array.isArray(payload.edits) && payload.edits.every(validEdit);
  return true;
}
function validRecords(value: unknown, minimum: number): TranscriptJournalEntry[] | null {
  return Array.isArray(value) && value.length >= minimum && value.every(validRecord) ? value : null;
}

// Shape check only. Any malformed field, foreign or nested record type, or unknown
// version makes the whole envelope inert, so forward and inverse stay atomic.
function parseEnvelope(data: unknown): Envelope | null {
  if (!isObject(data) || data.version !== TRANSCRIPT_TRANSACTION_VERSION) return null;
  const { kind, id, owner } = data;
  if (!validTransactionId(id) || !validOwner(owner)) return null;
  if (kind === "commit") {
    if (!onlyKeys(data, ["version", "kind", "id", "owner", "journal", "revert"])) return null;
    const journal = validRecords(data.journal, 1);
    const revert = data.revert === undefined ? [] : validRecords(data.revert, 0);
    return journal && revert ? { kind: "commit", id, owner, journal, revert } : null;
  }
  if (kind === "rollback") {
    if (!onlyKeys(data, ["version", "kind", "id", "owner", "revert"])) return null;
    const revert = validRecords(data.revert, 1);
    return revert ? { kind: "rollback", id, owner, revert } : null;
  }
  if (kind === "settle")
    return onlyKeys(data, ["version", "kind", "id", "owner"]) ? { kind: "settle", id, owner } : null;
  return null;
}

// Copies through JSON so the persisted entry never aliases caller-owned objects,
// then re-validates exactly what will be written.
function persist(envelope: Record<string, unknown>): TranscriptJournalEntry {
  let json: string;
  try {
    json = JSON.stringify(envelope);
  } catch {
    throw new Error("Transcript transaction must be JSON-serializable.");
  }
  const payload: unknown = JSON.parse(json);
  if (!isObject(payload) || !parseEnvelope(payload))
    throw new Error("Invalid transcript transaction; nothing was recorded.");
  return { entryType: TRANSCRIPT_TRANSACTION_ENTRY, payload };
}

// Hot-scan adapter. Ordinary entries return undefined without allocating. Envelopes
// return the overlay records they contribute: forward for a commit, inverse for a
// rollback, and none for status-only or malformed envelopes.
export function transcriptTransactionParts(entry: unknown): readonly TranscriptOverlayRecord[] | undefined {
  if (!isObject(entry) || entry.type !== "custom" || entry.customType !== TRANSCRIPT_TRANSACTION_ENTRY)
    return undefined;
  const envelope = parseEnvelope(entry.data);
  if (!envelope || envelope.kind === "settle") return NO_PARTS;
  const records = envelope.kind === "commit" ? envelope.journal : envelope.revert;
  return records.map((record) => ({ type: "custom" as const, customType: record.entryType, data: record.payload }));
}

// Overlay view of one entry: ordinary entries pass through as [entry].
export function transcriptOverlayRecords<T>(entry: T): readonly (T | TranscriptOverlayRecord)[] {
  return transcriptTransactionParts(entry) ?? [entry];
}

// Builds one atomic commit entry. Nothing is written here; the caller appends it.
export function stageTranscriptTransaction(
  owner: string,
  edit: { journal: TranscriptJournalEntry[]; revert?: TranscriptJournalEntry[] },
): { id: string; entry: TranscriptJournalEntry } {
  if (!validOwner(owner)) throw new Error("Transcript transaction owner must be a non-empty string.");
  const journal = validRecords(edit?.journal, 1);
  if (!journal) throw new Error("Transcript transaction needs one or more Freehand overlay records.");
  const revert = edit.revert == null ? [] : validRecords(edit.revert, 0);
  if (!revert) throw new Error("Transcript transaction inverse holds an invalid overlay record.");
  const id = randomUUID();
  return {
    id,
    entry: persist({ version: TRANSCRIPT_TRANSACTION_VERSION, kind: "commit", id, owner, journal, revert }),
  };
}

// Status-only marker recording that the request after this commit was accepted. The
// integration decides when that is proven; this module only records the marker.
export function settleTranscriptTransaction(owner: string, id: string): TranscriptJournalEntry {
  if (!validOwner(owner) || !validTransactionId(id))
    throw new Error("Settle needs an owner and a valid transaction id.");
  return persist({ version: TRANSCRIPT_TRANSACTION_VERSION, kind: "settle", id, owner });
}

// Reads the active ancestry only, newest first. The latest overlay mutation decides:
// a same-owner commit is the candidate; a rollback leaves nothing to undo; a foreign
// commit is review-only; a later direct edit makes the nearest live commit review-only.
// A /clear boundary or compaction ends eligibility, so nothing before it is offered.
export function transcriptRecovery(branch: readonly unknown[], owner: string): TranscriptRecovery | undefined {
  if (!validOwner(owner) || !Array.isArray(branch)) return undefined;
  const settled = new Set<string>();
  let tail: Commit | null = null;
  let directEdit = false;
  let index = branch.length - 1;
  for (; index >= 0; index--) {
    const entry = branch[index];
    if (!isObject(entry)) continue;
    const kind = scanKind(entry);
    if (kind === "cut") return undefined;
    if (kind === "overlay") {
      directEdit = true;
      break;
    }
    if (kind !== "envelope") continue;
    const envelope = parseEnvelope(entry.data);
    if (envelope?.kind === "settle") settled.add(ackKey(envelope.owner, envelope.id));
    else if (envelope?.kind === "commit") {
      tail = envelope;
      break;
    } else if (envelope?.kind === "rollback") return undefined;
  }
  if (tail) return judge(owner, tail, settled);
  return directEdit ? superseded(owner, branch, index - 1) : undefined;
}

// A later direct edit superseded the nearest commit that no rollback has undone.
function superseded(owner: string, branch: readonly unknown[], from: number): TranscriptRecovery | undefined {
  const rolledBack = new Set<string>();
  for (let index = from; index >= 0; index--) {
    const entry = branch[index];
    if (!isObject(entry)) continue;
    const kind = scanKind(entry);
    if (kind === "cut") return undefined;
    if (kind !== "envelope") continue;
    const envelope = parseEnvelope(entry.data);
    if (envelope?.kind === "rollback") rolledBack.add(envelope.id);
    else if (envelope?.kind === "commit" && !rolledBack.has(envelope.id)) {
      return {
        id: envelope.id,
        status: "review-only",
        reason: envelope.owner === owner ? SUPERSEDED_REASON : FOREIGN_REASON,
      };
    }
  }
  return undefined;
}

function judge(owner: string, commit: Commit, settled: ReadonlySet<string>): TranscriptRecovery {
  if (commit.owner !== owner) return { id: commit.id, status: "review-only", reason: FOREIGN_REASON };
  if (!commit.revert.length) return { id: commit.id, status: "review-only", reason: NOT_REVERSIBLE_REASON };
  return candidate(
    owner,
    commit.id,
    settled.has(ackKey(commit.owner, commit.id)) ? "accepted" : "pending",
    commit.revert,
  );
}

// Returns a fresh object and remembers its exact snapshot for rollback to verify.
function candidate(
  owner: string,
  id: string,
  status: "pending" | "accepted",
  inverse: TranscriptJournalEntry[],
): TranscriptRecovery {
  const snapshot = JSON.stringify({ id, status, inverse });
  const recovery: TranscriptRecovery = JSON.parse(snapshot);
  issued.set(recovery, { owner, snapshot });
  return recovery;
}

// Emits a rollback marker that re-applies the recorded inverse. Only an unaltered,
// same-owner, not-yet-emitted candidate from transcriptRecovery qualifies. The
// caller appends the entry; the next recovery read then sees the rollback.
export function rollbackTranscriptTransaction(
  owner: string,
  recovery: TranscriptRecovery | undefined,
): TranscriptJournalEntry | undefined {
  if (!validOwner(owner) || !recovery) return undefined;
  const record = issued.get(recovery);
  if (!record || record.owner !== owner || JSON.stringify(recovery) !== record.snapshot) return undefined;
  const { id, inverse }: TranscriptRecovery = JSON.parse(record.snapshot);
  const key = ackKey(owner, id);
  if (!inverse || emitted.has(key)) return undefined;
  const entry = persist({ version: TRANSCRIPT_TRANSACTION_VERSION, kind: "rollback", id, owner, revert: inverse });
  emitted.add(key);
  return entry;
}

export function releaseRollbackEmission(owner: string, id: string): void {
  if (validOwner(owner) && typeof id === "string" && id.length) emitted.delete(ackKey(owner, id));
}
