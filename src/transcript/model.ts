import type { Hash } from "node:crypto";

// The live transcript holds the whole visible conversation, unlike the bounded
// 1 MiB export workspace, so long sessions need a larger ceiling.
export const MAX_TRANSCRIPT_FILE_BYTES = 32 * 1024 * 1024;
// A separate, replayable structural journal. Tool-result text remains in the
// existing BATCH_ENTRY journal so every saved change stays independently
// reversible and compatible with existing overlays.
export const TRANSCRIPT_ENTRY = "omp-freehand-transcript";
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
  hash?: string;
};
export type TranscriptBuildOptions = { cache?: TranscriptBuildCache; incremental?: boolean };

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

export type BranchEntry = { id: string; message: unknown; index: number; key: string | null };
export type Located = {
  index: number;
  message: any;
  entry: BranchEntry | null;
  entryId: string;
  realId: string | null;
  toolCallId: string | null;
  group: string;
  editable: boolean;
};

export const KNOWN_GROUPS = Symbol("omp-freehand.transcript.groups");
export const MAX_ENTRIES = 10000;
