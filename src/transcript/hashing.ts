import type { Hash } from "node:crypto";

import { createSha256, sha256Hex } from "../fs-utils.ts";
import type { TranscriptBuildCache, TranscriptDoc, TranscriptEntry, TranscriptRole, TranscriptScope } from "./model.ts";

type EntrySerialization = {
  id: string;
  role: TranscriptRole;
  group: string;
  editable: boolean;
  text: string | null;
  tool: string | undefined;
  images: number | undefined;
  compact: string;
  pretty: string;
};
const serializedEntries = new WeakMap<TranscriptEntry, EntrySerialization>();
type DocParts = {
  scope: TranscriptScope;
  instructions: string;
  entries: TranscriptEntry[];
  compact: string[];
  pretty: string[];
  hash: string;
};
export const docParts = new WeakMap<TranscriptDoc, DocParts>();

export function docHash(doc: Pick<TranscriptDoc, "version" | "scope" | "instructions" | "entries">): string {
  return sha256Hex(
    JSON.stringify({ version: doc.version, scope: doc.scope, instructions: doc.instructions, entries: doc.entries }),
  );
}

export function docPrefix(scope: TranscriptScope, instructions: string): string {
  return `{"version":1,"scope":${JSON.stringify(scope)},"instructions":${JSON.stringify(instructions)},"entries":[`;
}

export function entrySerialization(entry: TranscriptEntry): EntrySerialization {
  const cached = serializedEntries.get(entry);
  if (
    cached &&
    cached.id === entry.id &&
    cached.role === entry.role &&
    cached.group === entry.group &&
    cached.editable === entry.editable &&
    cached.text === entry.text &&
    cached.tool === entry.tool &&
    cached.images === entry.images
  )
    return cached;
  const compact = JSON.stringify(entry);
  const pretty = JSON.stringify(entry, null, 2)
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
  const record: EntrySerialization = {
    id: entry.id,
    role: entry.role,
    group: entry.group,
    editable: entry.editable,
    text: entry.text,
    tool: entry.tool,
    images: entry.images,
    compact,
    pretty,
  };
  serializedEntries.set(entry, record);
  return record;
}

// SHA-256 over exactly the JSON.stringify shape used by docHash(). The hash
// state is snapshotted after every entry, so an unchanged prefix is hashed
// once and reused when later turns append entries.
export function hashEntries(
  scope: TranscriptScope,
  instructions: string,
  entries: TranscriptEntry[],
  compact: string[],
  cache?: TranscriptBuildCache,
): { hash: string; states: Hash[] } {
  const prefix = docPrefix(scope, instructions);
  let start = 0;
  let states: Hash[] = [];
  let h: Hash;
  if (
    cache &&
    cache.scope === scope &&
    cache.instructions === instructions &&
    Array.isArray(cache.entries) &&
    cache.entries.length > 0 &&
    Array.isArray(cache.states) &&
    cache.states.length > 0
  ) {
    const max = Math.min(cache.entries.length, entries.length);
    while (start < max && cache.entries[start] === entries[start]) start++;
  }
  if (start > 0 && cache && Array.isArray(cache.states) && cache.states.length > start) {
    states = cache.states.slice(0, start + 1);
    h = states[start]!.copy();
  } else {
    start = 0;
    h = createSha256().update(prefix);
    states = [h.copy()];
  }
  for (let index = start; index < entries.length; index++) {
    if (index > 0) h.update(",");
    h.update(compact[index]!);
    states.push(h.copy());
  }
  return { hash: h.copy().update("]}").digest("hex"), states };
}

export function transcriptOutput(doc: TranscriptDoc, hash: string, pretty: string[]): string {
  const head = `{\n  "version": ${doc.version},\n  "scope": ${JSON.stringify(doc.scope)},\n  "instructions": ${JSON.stringify(doc.instructions)},\n  "entries": [`;
  const body = pretty.length ? `\n${pretty.join(",\n")}\n  ]` : "]";
  return `${head}${body},\n  "hash": ${JSON.stringify(hash)}\n}\n`;
}
