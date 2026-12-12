// Editable transcript file: build, hash, write, read, plan, and adopt edits.
// Internal modules live under src/transcript/; this entry is the public surface
// imported by the rest of src/, scripts/, and tests.
export { TRANSCRIPT_ENTRY } from "./transcript/model.ts";
export { cacheEditDecision } from "./transcript/cache-decision.ts";
export { buildTranscript } from "./transcript/document.ts";
export { adoptTranscript, prepareTranscriptEdit } from "./transcript/adopt.ts";
export { transcriptPathFor, writeTranscriptFile } from "./transcript/file.ts";
export { readTranscriptChanges } from "./transcript/plan.ts";
export { prepareTranscriptRange } from "./transcript/range.ts";
export { applyStructural, emptyStructural, readStructural } from "./transcript/structural.ts";
export type { AdoptResult, TranscriptBuildCache, TranscriptDoc, TranscriptJournalEntry } from "./transcript/model.ts";
